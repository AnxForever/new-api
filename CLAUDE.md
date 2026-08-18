# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

`AGENTS.md` (imported above) holds the **binding rules** — JSON wrapper, DB portability, billing safety invariants, relaykit independence, test quality, protected project identifiers. Read them as requirements, not suggestions. This file adds the commands and the cross-file architecture those rules operate on.

Frontend-specific conventions live in `web/AGENTS.md`; `constant/README.md` and `pkg/billingexpr/expr.md` are authoritative for their subsystems.

## Commands

### Backend (Go)

There is no `go.work` (it is gitignored), and `relaykit/` is a second module wired in via `replace`. CI sets `GOWORK=off` everywhere — do the same locally so a stray `go.work` cannot mask a broken module boundary.

```bash
# main.go has //go:embed web/dist — Go will NOT compile without it.
mkdir -p web/dist && touch web/dist/index.html   # placeholder for backend-only work

GOWORK=off go build ./...
GOWORK=off go vet ./...
make test                       # both modules; skips root main pkg (embed)

# relaykit MUST be verified independently — a green root build proves nothing
cd relaykit && GOWORK=off go build ./... && GOWORK=off go vet ./... && GOWORK=off go test ./...
```

Single test / focused runs:

```bash
GOWORK=off go test ./relay/helper -run TestModelPriceHelper
GOWORK=off go test ./common -run TestQuotaFromFloat -v
cd relaykit && GOWORK=off go test ./relayconvert -run TestGolden

# Regenerate protocol-conversion golden files after an INTENDED output change
cd relaykit && GOWORK=off go test ./relayconvert -run TestGolden -update
```

### Frontend (`web/`, Bun only)

```bash
cd web
bun install
bun run dev            # rsbuild dev server :5173, proxies /api /mj /pg -> :3000
bun run typecheck      # tsgo -b — required after any .ts/.tsx change
bun run lint           # oxlint; fix all errors in touched files
bun run test           # vitest run
bun run build          # -> web/dist (must precede `go build` for a real binary)

bun run test src/lib/auth-session.test.ts                    # single file
bun run test src/lib/auth-session.test.ts -t "sign-out"      # single test by name
bun run test:watch src/features/channels/lib/__tests__/channel-field-update.test.ts

bun run format:check && bun run copyright:check   # AGPL header + oxfmt gates
bun run i18n:sync                                 # reorder locales, emit reports
```

CI (`.github/workflows/ci.yml`) runs: backend `go vet`/`go build`/`make test` for **both** modules, and frontend `typecheck` + `test`. `format:check`, `copyright:check`, `lint`, and `knip` are local discipline, not CI gates — run them yourself.

### Dev stack

```bash
make dev-api           # docker compose: Go backend :3000 + Postgres + Redis
make dev-web           # rsbuild dev server :5173  -> open this one
make dev               # both
docker compose -f docker-compose.dev.yml up -d --build new-api   # after Go changes
make reset-setup       # wipe setup wizard state to re-test onboarding
```

## Architecture

### Two Go modules

`relaykit/` is a standalone module (`replace ... => ./relaykit`) providing **protocol-layer DTOs and conversions only** — OpenAI Chat ↔ OpenAI Responses ↔ Claude Messages ↔ Gemini, for requests, responses, and streaming deltas. It knows nothing about HTTP serving, channels, auth, billing, or the database.

The dependency is strictly one-way: ~280 root files import `relaykit/dto`, `relaykit/types`, `relaykit/relayconvert`; relaykit imports nothing from the root. Breaking that direction breaks the module, and a root-module build will not catch it — see `relaykit/README.md` and the conversion quality matrix there.

Two seams keep it pure while still driven by host state:

- `relaycommon.RelayInfo` implements `convmeta.Meta` (`relay/common/relay_info.go:733`), so converters read model names, stream flags, and reasoning effort without importing the host.
- `service/request_converter.go` `init()` injects the real media loaders via `relayconvert.SetMediaResolver(...)` — relaykit itself never makes network calls.

### The relay request lifecycle

This is the money path; almost every backend change touches some part of it.

1. **Route** — `router/relay-router.go` maps each upstream-compatible endpoint to `controller.Relay(c, types.RelayFormatXxx)`. The *client-facing protocol* is the `RelayFormat` (OpenAI, Claude, Gemini, Responses, Image, Audio, Embedding, Rerank, Realtime…), chosen by URL, not by channel.
2. **Middleware** — `middleware.TokenAuth()` → `middleware.Distribute()` (`middleware/distributor.go`) resolves the model request and **selects a channel** from the in-memory group→model→channel index, unless the token pins a specific channel.
3. **`controller.Relay`** (`controller/relay.go:71`) is the orchestrator:
   `GetAndValidateRequest` → `relaycommon.GenRelayInfo` → token estimate → `helper.ModelPriceHelper` (produces `types.PriceData`) → `service.PreConsumeBilling` → **retry loop** over channels → `relayHandler` → settle. A `defer` refunds via `relayInfo.Billing.Refund(c)` on any error.
4. **`relayHandler`** (`controller/relay.go:36`) switches on `info.RelayMode` into `relay.TextHelper` / `ImageHelper` / `AudioHelper` / `EmbeddingHelper` / `ResponsesHelper` / `RerankHelper` / `GeminiHelper` / `relay_task.go`.
5. **Adaptor** — the helper resolves the provider adaptor and converts client format → upstream format, sends, then converts back.

`RelayInfo` (`relay/common/relay_info.go`) is the request-scoped state object threaded through all of it: identity, model names, format, `PriceData`, `Billing` session, token estimates, `QuotaClamp`, retry index, stream bookkeeping.

**It is built in two phases, and that split is load-bearing.** `GenRelayInfo` runs once *before* a channel exists; `info.InitChannelMeta(c)` runs inside each helper *after* a channel is picked, filling `ChannelMeta` (key, base URL, API type, param/header overrides) from the context keys `Distribute` wrote. That is what lets a single `RelayInfo` survive the retry-across-channels loop — so channel-specific state belongs in `ChannelMeta`, never in the base struct.

### Streaming

`IsStream` comes from the request DTO, then may be upgraded if the upstream replies `text/event-stream`. Reading uses one shared loop, `helper.StreamScannerHandler` (`relay/helper/stream_scanner.go`), wrapped by each provider's own `dataHandler`; writing uses the framing helpers in `relay/helper/common.go` (`SetEventStreamHeaders`, `ObjectData`, `ClaudeData`, `PingData`, `Done`).

When the client protocol differs from the channel's native one, streaming goes through relaykit's stateful converter: `NewResponseStreamState` → `ConvertStreamResponseChunk` per chunk → **`FinalizeStreamResponse` at EOF, which is mandatory** — some converters emit the terminal event and final usage only at that step.

Realtime (`/v1/realtime`) is a separate bidirectional path: `relay.WssHelper` (`relay/websocket.go`), dispatched straight from `controller.Relay`, bypassing `relayHandler`.

### Adding a provider / channel

- `constant/channel.go` — `ChannelTypeXxx` (what an admin picks in the UI), plus its `ChannelBaseURLs` entry and `ChannelTypeNames` label.
- `constant/api_type.go` — `APITypeXxx` (which adaptor implementation handles it).
- `common/api_type.go` — `ChannelType2APIType()` maps one to the other. An OpenAI-compatible provider usually needs **no** new adaptor: map it to `APITypeOpenAI` and give it a base URL.
- `relay/relay_adaptor.go` — `GetAdaptor(apiType)` is a plain switch returning a fresh adaptor; register there.
- `relay/channel/<name>/` — implement `channel.Adaptor` (`relay/channel/adapter.go`): `Init`, `GetRequestURL`, `SetupRequestHeader`, the `ConvertXxxRequest` family (OpenAI / Claude / Gemini / Responses / Image / Audio / Embedding / Rerank), `DoRequest`, `DoResponse`, `GetModelList`, `GetChannelName`. Async video/music providers implement `TaskAdaptor` instead, which additionally owns `EstimateBilling`.
- If the provider supports `stream_options`, add it to `streamSupportedChannels` (`relay/common/relay_info.go:326`).
- **Frontend metadata is manually mirrored, not generated** — a channel added only in Go will not appear in the admin UI. Update `web/src/features/channels/constants.ts` (`CHANNEL_TYPES`, `CHANNEL_TYPE_DISPLAY_ORDER`, and the relevant capability sets) and `web/src/features/channels/lib/channel-type-config.ts` (`CHANNEL_TYPE_CONFIGS`: icon, default base URL, hints, key validation).

Before finishing, sweep `grep -rn "case constant.ChannelType" --include="*.go"` — billing, model listing, upstream sync, and the distributor all carry per-channel switches that a new type may need.

Reuse `relaykit/relayconvert` for cross-protocol conversion rather than hand-rolling a new mapping.

### Billing and quota

Ratio-based by default; expression-based (`tiered_expr`) per model when configured.

- **Prices** — `setting/ratio_setting/*` holds model/group/cache/audio ratios in `types.RWMap`s, seeded from hardcoded defaults at boot (`InitRatioSettings`) and overridden from the DB options table.
- **`types.PriceData`** (`types/price_data.go`) carries the resolved price through pre-consume and settlement. Multipliers go in via `AddOtherRatio` (which rejects non-positive/NaN/Inf) — never write `OtherRatios` directly.
- **Pre-consume** — `service.PreConsumeBilling` → `service.NewBillingSession` picks a funding source (wallet vs subscription) and atomically reserves quota. Reservation is a Redis Lua check-and-decrement (`model/quota_reserve.go`) with a conditional-`UPDATE` fallback when Redis is off.
- **Settle** — `service.PostTextConsumeQuota` (`service/text_quota.go`) and the audio/wss/task equivalents compute the real cost and call `service.SettleBilling`, which applies the delta against the pre-consumed amount.
- **All quota→int conversion goes through `common/quota_math.go`** (`QuotaFromFloat`, `QuotaRound`, `QuotaFromDecimal`, plus `*Checked` and `*Strict` variants). Quota columns are int32, so these saturate and log. Bare casts are a rule violation — see the billing safety invariants in `AGENTS.md`.
- **Expression billing** — read `pkg/billingexpr/expr.md` before touching `relay/helper/price.go`, `service/tiered_settle.go`, or anything tiered.

### Configuration / options

Runtime settings live in the `options` DB table and mirror into `common.OptionMap`.

- **Preferred pattern**: define a struct in a `setting/*` package, register it in `init()` with `config.GlobalConfig.Register("name", &v)`. Option keys become `name.json_tag`, and load/update/export are handled generically by reflection (`setting/config/config.go`). No `model/option.go` edits needed.
- **Legacy pattern**: a bare global plus a hand-written case in `updateOptionMap` (`model/option.go`) — only for options needing custom validation or side effects.
- `model.InitOptionMap()` seeds at boot; `go model.SyncOptions(SyncFrequency)` re-reads the DB on a timer so **multi-node deployments converge without pub/sub**. A write applies locally immediately and propagates to peers within one sync interval.

### Caching

- **Channels/abilities** — `model/channel_cache.go` builds the full `group → model → []channelID` routing index in process memory (gated by `MemoryCacheEnabled`), updated in place on writes and fully resynced by `SyncChannelCache`. Note the documented lock-ordering constraint: release `channelSyncLock` before invalidating the pricing cache.
- **Users / tokens** — hand-rolled Redis hashes (`model/user_cache.go`, `model/token_cache.go`) with mutation fences so a concurrent reader cannot republish a pre-mutation snapshot. Auth-sensitive changes additionally use the version fence in `model/user_auth_cache.go`.
- **New caches** should use `pkg/cachex` (`HybridCache[V]`: Redis when enabled, in-memory LRU otherwise, one API).
- Pricing (`model/pricing.go`) and exposed ratios (`setting/ratio_setting/exposed_cache.go`) are short-TTL snapshots invalidated explicitly on write.

### Database

`model/main.go` chooses SQLite / MySQL / PostgreSQL from the `SQL_DSN` prefix; `LOG_SQL_DSN` optionally splits logs onto a separate DB (which may be ClickHouse). Migrations run **only on the master node**, mostly via GORM `AutoMigrate` plus a few hand-written steps for things SQLite cannot express.

Portability helpers used across `model/`: `lockForUpdate` (`model/locking.go`, no-ops on SQLite), `commonGroupCol`/`commonKeyCol` for the reserved words `group`/`key`, and `common.UsingMainDatabase()` / `common.UsingLogDatabase()` for dialect branches. See the DB rules in `AGENTS.md` before writing raw SQL.

### Frontend (`web/`)

React 19 + TanStack Router (file-based) + TanStack Query + Zustand, built by Rsbuild, styled with Tailwind v4 and Base UI.

- `src/routes/` is a thin layer: URL shape, `beforeLoad` guards, Zod `validateSearch`, error components. Real UI lives in `src/features/<feature>/` (`components/`, `lib/`, `hooks/`, `api.ts`, `types.ts`). `(auth)`/`(errors)` are URL-invisible groups; `_authenticated/` is the pathless layout that enforces the auth guard.
- **`src/routeTree.gen.ts` is generated** by the TanStack router rspack plugin during dev and build — never edit it, and don't add a codegen step.
- **HTTP**: `src/lib/http-client.ts` exports the shared axios instance (empty `baseURL`, `withCredentials`, GET de-duplication, business-error toasts, 401 → silent refresh → retry once). `src/lib/auth-session.ts` holds a *separate* client used only for `/api/user/auth/refresh`, to avoid recursive refreshes; it uses Web Locks and an epoch counter to stay race-safe.
- **Auth model**: the access token and user live only in memory (`src/stores/auth-store.ts`, not persisted). The durable credential is an httpOnly refresh cookie the frontend never reads. `src/lib/cookies.ts` is for UI preferences only.
- **Tests** live in module-scoped `__tests__/` directories; jsdom + `src/test-setup.ts`.
- `src/components/ui/` (shadcn primitives) and `routeTree.gen.ts` are excluded from lint and knip — treat them as generated.

### Frontend → binary

`main.go` embeds `web/dist` with `//go:embed`, and `router/web-router.go` serves it with an SPA fallback for non-`/v1`, non-`/api` paths. Consequences:

- A **real** build is always `bun run build` first, then `go build`.
- `web/dist` is gitignored, so a fresh checkout **cannot compile the Go binary** until you either build the frontend or create the placeholder shown above.

## Non-obvious gotchas

- `make test` deliberately excludes the root `main` package (it depends on the embed) and runs `relaykit` separately.
- Every file under `web/src` and `web/scripts` carries an AGPL + commercial-licensing header enforced by `copyright:check`; `format:check` strips and restores it around `oxfmt` so formatting never mangles it. New frontend files need the header. Go files do not use headers.
- `constant/` may import only the Go standard library — no project packages (`constant/README.md`).
- Backend i18n ships `en`, `zh-CN`, and `zh-TW` YAML files in `i18n/locales/`, keyed by constants in `i18n/keys.go`. Frontend i18n is separate (i18next, flat JSON, English source strings as keys); `bun run i18n:sync` rewrites locale files in base-key order and regenerates `web/src/i18n/locales/_reports/*.untranslated.json` — those reports are generated artifacts, not hand-edited.
- The upstream contribution workflow actively rejects unedited AI output: `.github/workflows/pr-check.yml` blocks the literal string `🤖 Generated with Claude Code` and requires the PR template at `.github/PULL_REQUEST_TEMPLATE.md`.
