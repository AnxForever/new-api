# Vibi 语音套件：New API 接入与能力说明

本轮候选语音套件按三层工作：兼容服务接收客户端协议，New API 执行本站鉴权、模型/音色路由和计费，Vibi 上游执行异步生成任务。Voice Tools 的用户任务由 New API 按账户归属管理。这里描述的是源码与候选部署配置；是否已经对公网开放，取决于相应服务和 Nginx 路由是否完成部署。

## 三个兼容服务

| 服务 | systemd 文件与默认监听 | 客户端接口 | 行为 |
|---|---|---|---|
| Vibi TTS adapter | scripts/vibi-deploy/vibi-tts.service，127.0.0.1:8090 | OpenAI 兼容 POST /v1/audio/speech | 提交 Vibi TTS 任务、轮询并下载完成的 MP3，最后返回音频字节 |
| ElevenLabs compatibility | scripts/vibi-deploy/vibi-eleven.service，127.0.0.1:8091 | GET /v1/models、GET /v1/voices、GET /v2/voices、POST /v1/text-to-speech/{voice_id}、POST /v1/text-to-dialogue | 将 ElevenLabs 格式请求转成 New API 语音请求；MP3 完成后返回；对话按段合成后拼接 |
| MiniMax compatibility | scripts/vibi-deploy/vibi-minimax.service，127.0.0.1:8092 | GET/POST /v1/get_voice、POST /v1/t2a_v2 | 将 MiniMax 基础格式请求转成 New API 语音请求；MP3 完成后返回 |

三个服务默认只监听回环地址。scripts/vibi-deploy/voice-suite-locations.conf 提供 HTTPS 精确路径转发配置；8091、8092 不能直接对公网开放。MiniMax 兼容服务是独立进程，需安装服务并配置反代后才可通过公共域名访问。本表不代表这些服务已经在线。

Vibi 凭据由适配器通过受限的服务端 EnvironmentFile 读取，不下发给浏览器或 New API 客户。示例只使用 YOUR_VIBI_API_KEY 等占位值。Vibi API Key、New API API Key、Vibi Voice ID 都不应写进公开文档或日志。

## 客户端使用哪种 TTS 接口

| 客户端协议 | Base URL 示例 | 路由 | 鉴权 | 响应 |
|---|---|---|---|---|
| OpenAI-compatible TTS | https://YOUR_NEW_API_DOMAIN/v1 | /audio/speech | Authorization: Bearer，本站 New API API Key | 200 + MP3 |
| ElevenLabs-compatible | https://YOUR_NEW_API_DOMAIN | /v1/text-to-speech/{voice_id} | xi-api-key，本站 New API API Key | 200 + MP3；/stream 也是完整音频生成后返回 |
| ElevenLabs dialogue-compatible | https://YOUR_NEW_API_DOMAIN | /v1/text-to-dialogue | xi-api-key，本站 New API API Key | 200 + MP3；每段 `inputs[]` 单独合成后拼接，按段计费 |
| MiniMax-format subset | https://YOUR_NEW_API_DOMAIN | /v1/t2a_v2 | Authorization: Bearer，本站 New API API Key | 200 JSON，data.audio 是 MP3 十六进制内容 |

OpenAI 兼容入口按已启用模型、音色提供商元数据和有效 provider 选择 ElevenLabs、MiniMax 或 CapCut。CapCut 和 MiniMax 系统音色的 ID 都可能是数字，原始 OpenAI TTS 请求要提供明确的 provider metadata；使用 Voice Studio 时由音色选择自动附带。New API Key 只放在请求头，不能放进 URL。

### MiniMax 原生格式兼容范围

源代码在 cmd/vibi-tts/minimax_compat.py。服务默认监听 127.0.0.1:8092，并通过已配置的 Vibi MiniMax provider 和 New API 计费，不直接连接 MiniMax 官方账户，也不使用 MiniMax 官网 API Key。

POST /v1/t2a_v2 接受 model、text、voice_setting、audio_setting、language_boost、stream 和 stream_options。当前兼容层允许 speech-2.8-hd、speech-2.8-turbo、speech-2.6-hd、speech-2.6-turbo、speech-2.5-hd-preview、speech-2.5-turbo-preview、speech-02-hd、speech-02-turbo、speech-01-hd、speech-01-turbo；账户中实际启用的模型仍以 New API 模型配置为准。文本上限 10,000 字符。

voice_setting 支持 voice_id、speed 0.5–2、整数 pitch -12–12、vol 0.01–10。audio_setting 只支持 MP3，可选采样率 16/22.05/24/32/44.1/48 kHz、码率 32/48/64/96/128/192/256/320 kbps、声道 1 或 2、force_cbr。请求体最大 1 MiB，返回音频最大 32 MiB。需要转码时必须安装 FFmpeg。

默认 output_format=hex，data.audio 返回 MP3 十六进制内容；output_format=url、PCM/WAV 等其他音频格式不支持。stream=true 只在完整音频生成后发一条 SSE 事件，不是实时分块。GET/POST /v1/get_voice 可分页浏览系统音色，voice_type=voice_cloning 会为已鉴权调用者提供 my-clone 占位别名；New API 会按当前调用者解析该别名并执行音色所有权检查。代码路径已实现，但尚未用获授权的真实私有克隆样本验收合成。此兼容子集没有 MiniMax 原生 /v1/voice_clone、文件上传、异步 TTS 或 MiniMax 专用 /v1/models 路由。

最小合成请求（响应 JSON 的 `data.audio` 是 MP3 十六进制文本）：

```bash
curl --fail-with-body -X POST "$NEW_API_BASE_URL/v1/t2a_v2" \
  -H "Authorization: Bearer $NEW_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"speech-2.8-hd","text":"你好，这是一段语音测试。","voice_setting":{"voice_id":"YOUR_MINIMAX_VOICE_ID","speed":1,"pitch":0,"vol":1},"audio_setting":{"format":"mp3"}}'
```

## 用户所有权异步任务（Voice Tools → My Tasks）

部署并启用本轮候选模块后，已登录用户可使用五类 New API owner-bound 任务：Long TTS、Dialogue、STT、Voice Changer、AI Dubbing。每条任务先写入带 owner 的 New API Task，再提交给 Vibi；列表、详情、产物、删除和重试按当前用户检查。Vibi 供应商全账户历史仍属于管理员 Shared account operations，不与 My Tasks 混用。

| 操作 | 用户接口或页面 | 备注 |
|---|---|---|
| 创建任务 | Voice Tools 表单；会话路由 POST /pg/vibi/v1/voice-jobs/{tts|dialogue|stt|changer|dubbing} | 需登录 session 和同源保护 |
| 查看任务 | Voice Tools → My Tasks；GET /api/user/voice-jobs/history 与 GET /api/user/voice-jobs/history/{task_id} | 仅本人的任务 |
| 下载产物 | Voice Tools 下载按钮；GET /api/task/{task_id}/artifacts | 由 owner-authenticated task 产生的链接获取 |
| 重试 | Voice Tools 重试按钮；POST /pg/vibi/v1/voice-jobs/{kind}/{task_id}/retry | TTS、Dialogue、Changer、Dubbing；STT 不支持重试 |
| 删除 | Voice Tools 删除按钮；DELETE /api/user/voice-jobs/{task_id} | 只能删除明确完成/失败的本人任务；供应商删除失败则保留本地任务和账单 |

New API 按本站价格和安全预留预算先预扣用户 quota，任务终态根据 provider 报告的实际 usage 结算。记录里的 Vibi credits_deducted 是供应商计量值，不等于客户支付的 New API quota。Vibi Plugin 单次提交采用 single-attempt；提交结果未知、上游结算未核清或实际 usage 超出预留时，任务标为未决并禁止安全重试。模型价格未配置时任务不可用，不会在没有预算时直接调用上游。

- Long TTS 返回完整 MP3，可选择 export_transcript 请求 SRT，预算预留按基础值增加约 15%。Dialogue 以多说话人脚本创建单个任务；目前不接受 export_transcript 参数。
- STT 上传后异步返回转写任务。language_code 必填；可选词/字符时间戳和说话人分离。额外导出仅限 SRT、TXT、HTML、segmented JSON，且必须 diarize=true 与 timestamps_granularity 为 word 或 character。普通 JSON transcript 在任务结果中；PDF/DOCX 不对普通用户开放。
- Voice Changer 使用 ElevenLabs 目标音色，最大 50 MiB、300 秒。
- Dubbing 支持 MP3/WAV/AAC/M4A/MP4/MOV，站内上限 64 MiB、9000 秒（2.5 小时）。源文件最多保留 24 小时，全部源文件缓存合计不超过 512 MiB；过期后必须重新上传才能重试。账务核对记录独立保留。
- Voice Jobs 通用文件上传上限 64 MiB。TTS 字数上限按所选模型执行（当前 UI 配置约 5,000–40,000 Unicode 字符）。
- STT 预扣率需配置 VIBI_STT_CREDITS_PER_SECOND；缺少安全预留时功能禁用。服务端根据实际 task 结果结算并显示最终 quota。

## 单一计价配置来源

scripts/setup-vibi-voice.py 是 2026-11-01 初始接入遗留脚本，只为当时的 eleven-v4 与 eleven-v4-turbo 两个同步 TTS 模型写 ModelRatio、AudioRatio 和新用户额度。它不是当前部署入口，也不应再次运行来给新增模型、MiniMax、STT、Dialogue、Changer 或 Dubbing 定价。

同步 TTS 的用户价格以 New API 当前模型价格配置为准，既有模型继续使用已保存的定价。新接入的模型和五类异步任务使用各自的价格表达式；异步任务的表达式按供应商实际 credits 结算。下方 2026-11-01 表格仅记录历史成本，不能代替当前站内价格配置。

## 上游成本（2026-11-01 实测）

| 模型 | 上游倍率 | 说明 |
|---|---:|---|
| `eleven_v4` | 1 积分/字符 | 2 字符实测扣 2 积分 |
| `eleven_v4_turbo` | 0.5 积分/字符 | 与 Flash/Turbo 同档 |

300 万积分按 $25.86 进货时，v4 成本约 ¥0.061/1000 字符，Turbo 约 ¥0.031/1000 字符。
小包（30 万 $5.68）成本 ¥0.134/1000 字符，只适合验货，不适合零售。

## 已知边界

- Vibi 上游按异步任务生成；对外的 TTS 接口会等整段音频完成后再返回，不提供真正的低延迟实时分块播放。
- 同步 TTS 音频最大 32 MiB，超过上限会明确失败，不返回截断的 MP3；较长内容使用异步 TTS。普通异步产物下载最大 512 MiB，Dubbing 产物最大 64 MiB。
- 转写上游 JSON 最大 16 MiB；任务记录只保存有界预览，完整转写通过 TXT 附件下载。
- 多角色对白使用一个独立 Dialogue 任务，不需要由客户端把每个说话人拆成单独的 TTS 请求。
- 提交结果未知时不自动重发付费任务，防止上游已受理但响应丢失后重复扣费；任务状态未查清前不要重试。

## 三分组与官方直连（2026-11-17）

站内只保留生图与 TTS 后，语音按路由拆成三个计费组，三者共用同一个 `vibi-tts` 适配器（`127.0.0.1:8090`）：

| 分组 | 倍率 | 适配器头 | 行为 |
|---|---:|---|---|
| `语音-智能` | 0.6 | `X-TTS-Route: auto` | 官方音色 + 文本含 `[标签]` → 官方；官方音色 + 普通文本 → Vibi；非官方音色带标签 → 400 |
| `语音-第三方` | 0.4 | `X-TTS-Route: vibi` | 全部走 Vibi；含方括号标签直接 400，不做静默删除 |
| `语音-官方` | 1.0 | `X-TTS-Route: official` | 强制官方；只认 `eleven-v3` / `eleven-v4` / `eleven-v4-turbo`，普通文本也走官方 |

New API 侧用渠道 `header_override` 固定路由：#38=`auto`、#71=`vibi`、#72=`official`。渠道 72 的 models 只有上面三个，别的模型在该组会 404。

**官方音色判定**（`official_voice_state()`，2026-11-17 重写）返回三态而不是布尔：

1. 账户音色列表（`GET /v1/voices`，缓存 300s）拿得到时，**以列表为准**——列表是账户的完整目录，能同时判定「在」和「不在」，所以它也能作废 `ELEVENLABS_DIRECT_VOICE_IDS` 里已经删掉的旧 id。旧实现先信白名单，导致白名单里残留的 id 被永久当作官方音色。
2. 列表拉取失败时退回白名单（白名单本身就是从账户导出的）。
3. 两者都不确定时，对这一个 id 发一次 `GET /v1/voices/{id}` 探针；404 是明确答复（not_official），其它失败是 `unknown`。

`语音-官方` 分组只在**确定**「不是官方音色」时才 400；`unknown` 直接放行让官方上游自己回答。这样上游抖动不会把一个可用音色变成 400。`语音-第三方` 仍然按「确认是官方音色」拒绝，避免把官方音色按第三方价卖出。

**官方音色白名单**（`ELEVENLABS_DIRECT_VOICE_IDS`）由账户导出，当前 25 个（21 premade + Jamy / Priscilla Yang / Rizal / Darian 四个 professional）。其中 premade 的 id 与 Vibi `/v1/default-voices` 一致，所以智能组在普通文本时能正常回落到第三方；professional 与 Voice Design 音色只存在于官方账户，智能组强制走官方。**新增或删除官方音色后要重新导出这个变量**，它只作为列表不可用时的兜底。

**音色元数据**：`GET /v1/voices`（catalog）与 `GET /v1/voices/library?source=default` 中，白名单音色带 `official: true`、`provider: "elevenlabs"`；shared 库不带。适配器用一次 `GET /v1/voices` 批量取官方元数据并缓存 300s，不会为每个音色单独发请求；批量拉取失败时 library 仍按白名单标 `official: true`，只是不做名称/试听地址替换。New API 的 `voiceCatalogItem` 会原样透传 `official/provider/description/preview_url`。

**预算**：`GET /v1/user` 的 `subscription.character_count / character_limit` 是唯一可信额度来源，缓存 20s，每次成功调用后失效。读取失败或额度异常时 **fail-closed** 返回 429「官方额度状态暂时不可用」，不会因为本地字符上限关闭而超支。`ELEVENLABS_MONTHLY_CHAR_BUDGET` 只作为可选的本地字符上限，线上为 `0`（关闭）。扣费以 credits 计（v3/v4 约 0.44–0.5 credits/字符），本地字符预算与官方按月重置日（购买日 14 号）不一致，不要再用字符数推算剩余额度。

## 官方音效 / 音乐 / Voice Design（2026-11-17，内部端点）

8090 适配器新增四个**只监听回环**的端点，供 New API 代理调用；nginx 从不代理 8090，所以它们不会暴露到公网：

| 端点 | 请求 | 响应 | 官方上游 |
|---|---|---|---|
| `POST /v1/sound-generation` | `{text, duration_seconds?, prompt_influence?, loop?, model_id?}` | `audio/mpeg` | `/v1/sound-generation` |
| `POST /v1/music` | `{prompt, music_length_ms?, model_id?, force_instrumental?}` | `audio/mpeg` | `/v1/music` |
| `POST /v1/text-to-voice/design` | `{voice_description, text?, guidance_scale?, should_enhance?}` | 官方原始 JSON `{previews:[...]}` | `/v1/text-to-voice/create-previews` |
| `POST /v1/text-to-voice` | `{voice_name, voice_description, generated_voice_id}` | 官方原始 JSON | `/v1/text-to-voice` |

限制与超时：SFX `duration_seconds` 0.5–30、`text` ≤1000；Music `music_length_ms` 3000–120000（主动封顶 120s，官方允许 600s）、prompt ≤2000；Voice Design 描述 20–1000，预览 `text` 若传必须 **100–1000 字符**（官方硬限制）；不传 `text` 时 facade 自动补 `auto_generate_text: true`，三条自动试听约 1.5MB，该端点响应上限单独放宽到 4MB。适配器等上游 SFX/Design 120s、Music 300s，New API 侧音乐代理也应 ≥300s。

额度：四个端点都走 `official_credit_check()`（读 `/v1/user`，失败 fail-closed 429），预检估算 SFX 12 credits/秒、Music 67 credits/秒、Voice Design 2000 credits/次；成功后 `official_credit_spent()` 让下一次请求重读真实余额。官方 4xx 的 `detail[0].msg` 会带进错误文本，便于前端提示（不会回显密钥）。

**音色解析不再静默替换**：`resolve_voice()` 只接受音色 id 或已知别名；传显示名/不存在的声音会返回 400「unknown voice ...（请调用 GET /v1/voices 获取可用音色 id）」，不再悄悄换成默认音色。默认音色 `VIBI_VOICE_ID` 设为 Nina（中文），避免省略 voice 时合成英文 Bella。

**动态官方音色索引**：`catalog()` 现在收录账户 `/v1/voices` 里的全部音色（premade、professional、Voice Design 生成的 generated），都带 `official: true`、`provider: "elevenlabs"`、`category`。`GET /v1/voices/library?source=default` 会把不在 Vibi 默认列表里的账户音色（Jamy、Design 生成的音色）合并进去并按 id 去重，`search` 同时过滤合并项；`source=shared` 不合并。`synthesize()` 对「在账户里但不在 21 个静态白名单」的音色（设计音色、Jamy）即使普通文本也强制走官方；`语音-第三方` 组遇到这类音色直接 400，不会落到 Vibi 报 voice not found。创建成功后立即失效索引缓存。

## 实测耗时（2026-11-01，v4，中文）

| 输入长度 | 提交返回 | 端到端完成 | 轮询次数 |
|---:|---:|---:|---:|
| 50 字符 | 1.3s（冷） | **2.9s** | 1 |
| 300 字符 | 0.5s | **7.3s** | 6 |
| 1200 字符 | 0.5s | **21.4s** | 12+ |

提交本身很快，时间基本都在上游排队与合成。对 RP 的含义：一条 200 字回复约 5 秒，
不是“按键即出声”。缓存和并发控制因此是必需项，不是优化项。

## 稳定性设计

| 机制 | 行为 | 参数 |
|---|---|---|
| 音频缓存 | 同一模型+音色+语言+文本直接回文件，**不再扣上游积分** | `VIBI_CACHE_DIR`、`VIBI_CACHE_TTL`（默认 7 天） |
| 并发闸门 | 超过上限的请求最多排队，等不到就返回 429 | `VIBI_MAX_IN_FLIGHT`（默认 4）、`VIBI_QUEUE_TIMEOUT`（默认 10s） |
| 轮询退避 | 间隔按 1.5 倍增长，封顶 2s，减少无谓查询 | `VIBI_POLL_INTERVAL` |
| 故障切换 | 主上游提交失败、或任务重试耗尽后，自动改用备用上游 | `VIBI_FALLBACK_BASE_URL` + `VIBI_FALLBACK_API_KEY` |
| 健康探测 | `GET /healthz?deep=1` 探测上游读余额，结果缓存 30s | 无需配置 |
| 错误语义 | 提交失败 502（可重试）、任务失败 502（上游退款）、超时 504（禁止重试） | `VIBI_TASK_RETRIES`、`VIBI_TASK_RETRY_DELAY` |

## 反代与部署拓扑

```
客户端 → nginx(443) → New API → 127.0.0.1:8090 adapter → 代理/IP → api.vibi.pro
```

- **适配器只绑回环**，不要给它配公网入口，也不要加进 nginx 的 server_name。
- New API 若跑在容器里，`base_url` 不能写 `127.0.0.1`：要么让适配器监听 docker 网桥地址，
  要么把适配器放进同一个 compose 网络，用服务名访问。
- 适配器与 New API **同机**最省事：一次语音要两次往返（提交+轮询），跨机只会放大延迟。
- 出口代理选**静态 ISP IP**（按 IP 计费、不限流量）；住宅代理按 GB 计费，语音下载会持续消耗。
  配置方式：`VIBI_PROXY_URL=http://user:pass@ip:port` 或 `socks5://user:pass@ip:1080`。
- 缓存目录放本地 SSD，并纳入备份排除；它不是权威数据，删掉只会让下一次重新合成。

systemd 示例：

```ini
[Unit]
Description=vibi-tts adapter
After=network-online.target

[Service]
User=anx
WorkingDirectory=/opt/anx/vibi-tts
Environment=VIBI_BASE_URL=https://api.vibi.pro
Environment=VIBI_LANGUAGE_CODE=zh
Environment=VIBI_MAX_IN_FLIGHT=4
Environment=VIBI_CACHE_DIR=/var/lib/vibi-tts/cache
EnvironmentFile=/opt/anx/vibi-tts/vibi.env
ExecStart=/opt/anx/vibi-tts/vibi-tts --listen 127.0.0.1:8090
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
```

`vibi.env` 里放 `VIBI_API_KEY`、`VIBI_VOICE_ID` 与 `VIBI_PROXY_URL`，权限 `600`。

## 出口与 Cloudflare（2026-11-01 复核，结论有更正）

早期一次直连出现 TLS 重置、走代理出现 `1010`，当时判断为“指纹封锁”。加上浏览器 `User-Agent`
后复测，**同样的机器直连与走 Clash 都返回 `401`**——401 表示已经穿过 Cloudflare，只是没带 key。
所以之前的失败是**缺少浏览器 UA** 导致的，不是 IP 被封，代理不是必需品。

适配器固定发送浏览器 UA 与 `Accept`，并按需支持代理：

```sh
# 不需要代理时留空；需要时支持 http 与 socks5
VIBI_PROXY_URL=http://user:pass@STATIC_IP:PORT
VIBI_PROXY_URL=socks5://user:pass@STATIC_IP:1080
```

上线前仍要在**目标机**确认一次，返回 401/200 都算通，`403`/超时才需要换出口：

```sh
curl -sS -o /dev/null -w '%{http_code}\n' -A 'Mozilla/5.0 Chrome/131.0' \
  -H "xi-api-key: …" https://api.vibi.pro/v1/auth/me
```

若确实被指纹规则拦截，三条路：换出口 IP、给适配器加 TLS 指纹模拟（uTLS）、
或改用同步协议的 OpenAI 兼容上游（Oxyy/OpenRouter，单价更高）。

## 本机端到端实测

用真实 key 跑适配器（v4，中文）：`200 audio/mpeg`，30,138 字节，**4.69 秒**；
同一句再请求一次 **0.01 秒**，走上游提交次数仍为 1——缓存确实省掉了重复扣费。

## 凭证

`VIBI_API_KEY` 只放在适配器进程，不写进 New API 渠道、不进仓库。泄露后到 Vibi 控制台
「API Docs → Regenerate API key」轮换。

## 历史部署步骤（2026-11-01，已归档）

旧步骤已不适用于本轮候选套件，请按文首 scripts/vibi-deploy/ 服务与 Nginx 配置核对本次安装。不要运行旧 setup-vibi-voice.py 为新增模型或异步任务设价。

## 历史部署状态（2026-11-01 快照）

> 以下只记录当日观测，不能代表本轮候选服务已部署、在线或可从公网访问。


服务器没有 Go（只有 Python 3.10），因此线上跑的是本目录的 Python 版 `vibi_tts.py`，
逻辑与 Go 版一致（缓存、并发、故障切换、退避、健康探测）。

| 项 | 值 |
|---|---|
| 服务 | `systemctl status vibi-tts` → active，监听 `127.0.0.1:8090` |
| 代码 | `/opt/vibi-tts/vibi_tts.py`（由本地 gzip+base64 经云助手写入） |
| 配置 | `/opt/vibi-tts/vibi.env`（600，含 key 与静态 IP 代理） |
| 出口 | 静态 IP `198.173.9.203:443`（HTTP/SOCKS5 均验证可穿过 Cloudflare） |
| New API 渠道 | id 38，`vibi-tts`，OpenAI 类型，base `http://127.0.0.1:8090` |
| 渠道分组 | 写代码、酒馆、stepfun、agentrouter、grok-free、生图、codex-private |
| 计费 | `eleven-v4` 倍率 5.479452、`eleven-v4-turbo` 3.082192，`AudioRatio=0` |
| 端到端 | 7 个字符 → `200` + 23,868 字节 MP3，5.4 秒，New API 记账 **38 配额**（≈¥0.0064） |
| 端口 | `ufw` 只放行 22/80/443；New API 虽监听 `*:3000`，外网不可达，仅 nginx 本地反代 |

## 域名切换的阻塞点

`anxforever.shop` 的 NS 是阿里云 `dns15/16.hichina.com`，但**该域名不在当前云账号下**：
DNS API 返回 `IncorrectDomainUser`。因此 `ai.anxforever.shop` 记录无法由代码创建。

在域名控制台加一条 `ai` A 记录指向生产机公网 IP（本机 `migrate/.env` 里记着）后，执行：

```sh
# 1. 给 ai 子域签证书
certbot certonly --nginx -d ai.anxforever.shop
# 2. 用 scripts/vibi-deploy/nginx-anxforever.conf 替换站点配置（先备份）
nginx -t && systemctl reload nginx
```

切换前 `anxforever.shop` 保持原商城不动；切换后主域是 New API、`ai.` 是原商城。

## 全站只保留语音（2026-11-01 执行）

按运营决定，New API 停用了除语音外的全部渠道，**只停用、不删除**：

| 项 | 值 |
|---|---|
| 数据库备份 | `/opt/new-api/data/new-api.db.bak-voice-only-<时间戳>` |
| 回滚清单 | `/opt/new-api/rollback-voice-only.json`（含每个渠道的先前状态） |
| 已停用 | 16 个渠道：8、9、10、11、15、18、19、21、22、27、31、32、34、35、36、37 |
| 保留 | 38 `vibi-tts`，10 个 `eleven-*` 模型 |
| 验证 | `/v1/models` 只剩 10 个 `eleven-*`；语音请求仍 `200` / 23,868 字节 / 缓存命中 8ms |

回滚（任一步）：把清单里的 id 以 `status` 恢复为原值，调用
`POST /api/channel/status/batch {"ids":[…],"status":1}`；数据库整体回滚则停服后覆盖备份文件。

影响面确认：依赖写代码、酒馆对话、生图、grok、glm 等模型的令牌会立即收到
`model_not_found`，这些请求不再有可用渠道。

## 新站定价、注册与分组（2026-11-01 定稿）

线上是**单分组**（键 `default`，显示名“语音”）。这套二进制的注册逻辑固定把新用户放进
`default`，因此唯一分组的键必须叫 `default`，否则新用户会被 `Group default has been deprecated` 拒绝。
Key 创建页也只会显示这一个分组。

| 项 | 值 |
|---|---|
| 计费倍率 | v4 / v3 / multilingual / storytel：120.45；turbo / flash / conversational：60.225（`USDExchangeRate=1`） |
| 折合人民币 | 标准档实扣 ¥0.2409 / 1000 字符；Turbo/Flash 实扣 ¥0.12045 / 1000 字符。宣传四舍五入时写“约 ¥0.24 / 约 ¥0.12” |
| 显示货币 | `QuotaDisplayType=CNY`、`USDExchangeRate=1`、`Price=1`：**充值 ¥1 = 余额 ¥1 = 500,000 配额** |
| 注册赠送 | `QuotaForNewUser=602250` = **¥1.2045 面值**（2026-11-10 重新开启） |
| 注册方式 | QQ 邮箱 + 邮箱验证码；`EmailVerificationEnabled=true`、`EmailDomainRestrictionEnabled=true`、`EmailDomainWhitelist=["qq.com"]` |
| 邀请奖励 | `QuotaForInviter=301125`、`QuotaForInvitee=301125`（双方各约 ¥0.602） |
| 邀请码 | `RegisterInvitationCodeEnabled=false`（开放 QQ 邮箱注册；邀请奖励通过用户的 aff 邀请链接触发） |

- 邀请上限：`MaxInviteCountPerUser=10`，每个用户最多拿到 10 次邀请奖励；达到后新用户仍可正常注册，但不再计入邀请奖励。
- `eleven-turbo-v2` / `eleven-flash-v2` 不支持中文语言码，已从渠道和模型库下架，避免用户选到必报错的模型。

按金额设赠送额度：`配额 = 人民币金额 × 500000`。例如 ¥0.5 → 250000、¥1 → 500000、¥2 → 1000000。
当前 602250 是为了送约 5,000 个 v4 字符。
后台路径：系统设置 → 运营设置 → 新用户注册赠送额度。

模型库包含 8 个文字转语音模型和 3 个兼容别名；兼容名的描述与供应商均指向实际 ElevenLabs 通道，不能误标为 OpenAI 原生模型。

### 分组自愈与巡检（2026-11-02）

后台用户表的「分组」列显示的是 `users.group` 原值，不做显示名映射。分组名只有在
`GroupRatio` 里存在，或被至少一个启用渠道提供时才可用；否则账号能登录，但请求
找不到可用渠道。

- 注册兜底：`User.BeforeCreate` 只有在配置的默认分组存在于 `GroupRatio` 时才采用它，
  否则回退到 `default`（或第一个已配置分组），默认分组配错不会再批量制造不可用账号。
- 启动自愈：master 节点在 `InitOptionMap()` 之后调用 `RepairInvalidUserGroups()`，
  把既无倍率也无启用渠道的分组里的用户迁回可用分组；仍有渠道的分组保持原样。
- 监控：`anx_monitor.py` 增加「用户停在无效分组」告警，日报增加「无效分组」一行；
  `ALERT_EMAIL` 支持逗号分隔多个收件人；`/healthz?deep=1` 的探测超时放宽到 25 秒，
  避免上游慢时误报适配器不可达。
- 一次性修复旧库（新二进制尚未上线时）：把 `scripts/monitor/repair_user_groups.py`
  传到服务器（例如 `/opt/anx-monitor/`），先
  `python3 repair_user_groups.py --dry-run` 看清单，去掉 `--dry-run` 执行。
  脚本会先备份 SQLite，并同步修正无效的
  `general_setting.default_user_group`；改完重启 new-api，让用户分组缓存失效。

### 计费单位：字符（含实测）

按 Unicode 码点计数，包含空格、换行和标点；单个汉字、英文字母及简单 emoji 通常为一个码点，组合 emoji 可能为多个码点。
**不按 UTF-8 字节**；成功的重复请求和缓存命中请求也收费。免费试听页的静态示例不收合成费用。

| 文本 | 字符数 | v4 上游扣积分 | 折合人民币（¥0.24/1000） |
|---|---|---|---|
| `汉字` | 2 | 2 | ¥0.00048 |
| `A1` | 2 | 2 | ¥0.00048 |
| `，。` | 2 | 2 | ¥0.00048 |
| `😀` | 1 | 1 | ¥0.00024 |
| `hello` | 5 | 5 | ¥0.0012 |
| `你好，世界。` | 6 | 6 | ¥0.0014 |

Turbo/Flash 按 0.5 积分/字符并**向上取整**：1 字符扣 1 积分，3 字符扣 2 积分，长文本趋近 0.5。

### 与 ElevenLabs 官方 API 常规单价对比（2026-11-01 复核）

依据 [官方 API 定价页](https://elevenlabs.io/pricing/api) 的按字符常规价，不使用旧 Creative 套餐额度或首月促销推算。
[2026-10-30 汇率](https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY)：1 USD = 6.6529 CNY。

| 档位 | 官方 / 1000 字符 | 本站 / 1000 字符 | 低于官方约 |
|---|---:|---:|---:|
| v4 / v3 / Multilingual 标准档 | $0.08 ≈ ¥0.532232 | ¥0.2409 | 54.74% |
| v4 Turbo / v3 Conversational / Flash-Turbo | $0.04 ≈ ¥0.266116 | ¥0.12045 | 54.74% |

宣传口径为“较官方 API 常规单价省约 55%”，相当于约 4.5 折；此前“官方 2 折”缺少正确对照，已更正。官方税费、首月促销及企业议价不包含在此比较中。


### 真实上游历史成本估算

上游按积分进货：一张 **$5.68 / 300,000 积分**的兑换码，折合 **$18.93 / 百万积分**。
v4 实测 1 积分/字符，Turbo 0.5 积分/字符，因此成本：

| 档位 | 成本 / 百万字符 | 售价 | 毛利 | 毛利率 |
|---|---|---|---|---|
| v4 | $18.93 ≈ ¥138.2 | ¥240.9 | ¥102.7 | 42.6% |
| Turbo | $9.47 ≈ ¥69.1 | ¥120.45 | ¥51.35 | 42.6% |

注意：若折扣码断供、只能按官网 ₫399,000 / 300,000 积分（≈$51/百万积分）进货，
v4 成本会升到 ¥372 / 百万字符，现价将无法覆盖，需要同步涨价。

## 音色映射与客户端适配（2026-11-01）

适配器内置 12 个中文音色，OpenAI 的 `voice` 名称与 RP 常用别名都映射到具体音色 ID；
也接受直接传 ElevenLabs 音色 ID。未知名称回退到默认音色而不是报错，避免客户端整段失败。

| 别名 | 音色 | 性别 |
|---|---|---|
| `alloy` / `girlfriend` | Nina · 甜系少女 | 女 |
| `echo` / `boyfriend` | 小凡 · 温柔少年 | 男 |
| `fable` | Yun · 播音女声 | 女 |
| `onyx` | Jason · 低沉磁性 | 男 |
| `nova` | 珊珊 · 活力少女 | 女 |
| `shimmer` | 婷婷 · 温柔甜美 | 女 |
| `ash` | 星河 · 温暖磁性 | 男 |
| `ballad` | Adam · 沉稳旁白 | 男 |
| `coral` | Yoko · 治愈女声 | 女 |
| `sage` | 小宸 · 温柔台腔 | 女 |
| `verse` / `asmr` | 阿曼 · 轻柔 ASMR | 男 |
| `anime` | Lulu · 活泼动漫 | 女 |

公开音色列表：`GET https://anxforever.shop/v1/voices`（不需要鉴权，返回 `voice_id`、名称、性别、别名）。
自定义音色映射可放 JSON 文件并用 `VIBI_VOICE_MAP_FILE` 指向，格式 `{"别名": {"id": "...", "name": "...", "gender": "..."}}`。

### 模型名兼容

很多客户端把模型写死为 OpenAI 的名字。渠道 38 已同时挂上并计价：

| 客户端模型名 | 实际走 | 倍率 |
|---|---|---|
| `tts-1` | eleven_v4_turbo | 3.082192 |
| `tts-1-hd` | eleven_v4 | 5.479452 |
| `gpt-4o-mini-tts` | eleven_v4_turbo | 3.082192 |

### SillyTavern（酒馆）

它的 OpenAI TTS 走服务端 `/api/openai/generate-voice`，复用「OpenAI 连接」的 Base URL 与 Key，
并且默认模型就是 `tts-1`（已兼容）。因此：

- 聊天用 Claude / Gemini 等其它来源时，把 OpenAI 连接指向 `https://anxforever.shop/v1`、Key 填本站 `sk-...`，
  然后在 TTS 扩展里选 **OpenAI**，音色选 Alloy / Onyx / Nova 等即可。
- 聊天也用 OpenAI 时，两者共用同一 Base URL，需要用户侧做路径分流（只把 `/v1/audio/speech` 指到本站），
  否则聊天会因为没有对话模型而失败。
- 如果客户端版本无法修改 ElevenLabs 上游地址，请选择可自定义地址的 OpenAI 兼容 TTS；
  允许自定义 ElevenLabs 域名的客户端可以使用下面的兼容层。

### 其它 RP 客户端

凡支持「独立配置 OpenAI 兼容 TTS 地址」的客户端（RisuAI 等）：
Base URL 填 `https://anxforever.shop/v1`，Key 填 `sk-...`，模型 `tts-1` 或 `eleven-v4-turbo`，
音色填上表别名；返回即 MP3。

### 延迟说明

上游按任务生成，实测 8–10 字符约 4 秒，首次或冷启动可能 10 秒以上；相同文本命中缓存后 <100ms。
RP 每轮文本不同，按 4 秒预期设计；要更低延迟优先选 `eleven-flash-v2.5` / `eleven-turbo-v2.5`。

## ElevenLabs 兼容层与音色试听页（2026-11-01）

### 兼容层 `vibi-eleven`

独立 systemd 服务（`/opt/vibi-tts/eleven_compat.py`，监听 `127.0.0.1:8091`），
把 ElevenLabs 形状的请求翻译成 New API 的 `/v1/audio/speech`，**计费仍由 New API 的令牌完成**。

| 路由 | 说明 |
|---|---|
| `GET /v1/voices` | ElevenLabs 形状的音色列表，带 `preview_url` |
| `GET /v2/voices` | 官方分页结构，支持搜索、页大小和下一页 token |
| `GET /v1/voices/{voice_id}` | 单个音色，也接受别名 |
| `GET /v1/models` | 可用的 `eleven_*` 模型名 |
| `POST /v1/text-to-speech/{voice_id}` | 返回 MP3；`xi-api-key` 填本站 `sk-` 令牌 |
| `POST /v1/text-to-speech/{voice_id}/stream` | 同上（一次性返回完整音频） |
| `POST /v1/text-to-dialogue` | ElevenLabs 多人对话：按 `inputs[]` 逐段调 `/v1/audio/speech`，再用 ffmpeg 拼成一个 MP3 |
| `POST /v1/text-to-dialogue/stream` | 同上（一次性返回完整音频） |

对话接口的 `model_id` 缺省为 `eleven_v3`；每段必须带 `text` 和 `voice_id`。
上限：20 段、10 个不同音色、合计 20,000 字符；每段独立计费，某段失败会中止并返回该段的上游错误。
拼接优先用 ffmpeg 无损 copy，参数不一致时转码为 128 kbps MP3；没有 ffmpeg 时退化为按字节连接。

鉴权：读 `xi-api-key` 或 `Authorization: Bearer`，无效令牌返回 401。
实测 13 个字符 → 上游 200 / 44,348 字节，New API 记账 **40 配额**（turbo 倍率 3.082，13×3.082≈40）。
`model_id` 使用模型列表返回的 `eleven_*` 名称；未知值返回 400，不会静默切换模型。

nginx 把 `/v1/text-to-speech/`、`/v1/text-to-dialogue`、`/v1/voices`、`/v1/voices/` 指到 8091；`/v1/audio/voices` 仍直连适配器。

`scripts/vibi-deploy/eleven-models-map.conf` 应放在 nginx 的 `http` 上下文，
`eleven-models-location.conf` 应 include 到站点已有的 HTTPS `server` 内。
前者按请求头区分同名的 `/v1/models`：仅带 `xi-api-key` 的 GET 进入 ElevenLabs
兼容服务；OpenAI 的 `Authorization`、Anthropic、Gemini 及其优先级保留。
浏览器的 ElevenLabs CORS 预检也进入兼容服务。后者还将 `/v2/voices` 转到 8091。
不要把整个 `/v1/models` 无条件改成 ElevenLabs，其他协议的客户端仍依赖原有响应格式。

公开发现接口只返回公共预设音色及 `my-clone` 占位项，不返回共享上游账号下的私人
克隆元数据。合成仍由 New API 校验 Key、解析自己的克隆并执行音色权限检查；兼容层
直接透传 `voice_settings`，保持真实 Voice ID 不变。

兼容范围为模型/音色发现及基础 MP3 合成。`/stream` 是缓冲兼容，非实时流式；
MP3 参数不承诺精确码率转换，其他音频格式明确拒绝。客户端接入说明见
[克隆音色调用指南](voice-cloning-api.md#7-elevenlabs-协议客户端含只有-elevenlabs--minimax-的客户端)。

### 试听页

`https://anxforever.shop/voices` 是静态页（`scripts/voices-page/index.html`），
运行期从 `/v1/voices` 渲染 12 张卡片；试听文件在 `/opt/anx-sound/previews/<voice_id>.mp3`，
由 `scripts/voices-page/generate-previews.py` 生成（调用本机适配器，每句约 22 字符、12 个音色一次约 264 积分）。
nginx 用 `alias` 直接出 `audio/mpeg`；**不要在该 location 里用 `try_files`**，alias 与 try_files 组合会拼错路径并把请求打回 SPA。

### 客户端边界

酒馆（SillyTavern）服务端把 ElevenLabs 上游写死为 `https://api.elevenlabs.io`，
所以它的 ElevenLabs 提供商不会走本站兼容层；能用本站的是：OpenAI TTS（模型 `tts-1` 已兼容）
以及任何允许自定义 ElevenLabs Base URL 的客户端。

## 站点收尾：通知、图标、缓存与首屏（2026-11-01）

### 通知与签到

- `Notice` / `About` 已替换为新站文案（注册送 ¥1.20 额度、邀请双方各 ¥0.60、¥0.24/¥0.12 每 1000 字符、音色页链接）。
  `/api/notice` 与 `/api/about` 均返回新内容，页面刷新即可。
- `checkin_setting` 原先开启且 `min_quota=5,000,000`，现已关闭并把 min/max 都改为 0；
  `/api/status` 的 `checkin_enabled=false`，即使误开奖励也是 0。

### 试听“点了没声音”

最初部署时 `/voices/previews/*.mp3` 因为 `alias` + `try_files` 组合错误地返回了 SPA 的 HTML 且带缓存头，
浏览器把这段 HTML 当成音频缓存了。修复：去掉 `try_files`，并给音色列表的 `preview_url`
统一加 `?v=2` 强制换 URL。实测 `audio.duration=4.05`、`readyState=3`、无 error。

### 图标与 Service Worker

- 新增 `/opt/anx-sound/favicon.svg`，并在 HTML `</head>` 前注入
  `<link rel="icon" type="image/svg+xml" href="/favicon.svg?v=3">`，绕开浏览器对旧 `/favicon.ico` 的缓存。
  注入用 `sub_filter`，因此 `location /` 对上游发送 `Accept-Encoding: ""`（nginx 再对客户端 gzip）。
- `/sw.js`、`/service-worker.js` 现在返回真实的注销脚本：清空 Cache Storage 并 `unregister()`，
  用来清理旧商城留下的 Service Worker；`/manifest.json` 返回新站 manifest，不再落到 SPA HTML。

### 首屏性能实测

| 资源 | gzip 传输 |
|---|---|
| `index.js` | 1,472,432 |
| `96047.js` | 206,483 |
| `vendor-ui-primitives.js` | 112,120 |
| `index.css` | 63,764 |
| `lib-react.js` | 59,814 |
| `vendor-tanstack.js` | 52,118 |
| **合计** | **≈1.97 MB** |

跨境链路上近 2MB 是“跳转慢”的主因，不是服务端处理慢。已做：`/static/` 改为
`Cache-Control: public, max-age=2592000, immutable`，二次访问走本地缓存；gzip 正常（`index.js` 5.15MB → 1.47MB）。
当前 nginx 1.18 没有 brotli 模块、apt 也没有 `libnginx-mod-brotli`，进一步只能靠 CDN 或前端拆包。

## 音色参数 voice_settings（2026-11-01，2026-11-02 接入工作台）

ElevenLabs 客户端可以按官方文档传 `voice_settings`，现已透传到上游：

| 字段 | 范围 | 说明 |
|---|---|---|
| `stability` | 0–1 | 稳定性 |
| `similarity_boost` | 0–1 | 相似度 |
| `style` | 0–1 | 风格强度（部分模型支持） |
| `use_speaker_boost` | bool | 音色增强 |
| `speed` | 0.7–1.2 | 语速，超范围返回 400 |
| `pitch` / `vol` | -12–12 / 0.01–10 | MiniMax 与 CapCut 专用，ElevenLabs 会忽略 |

实现要点：

- **New API 会丢弃非 OpenAI 字段**，所以兼容层把 `voice_settings` 和 `language_code`
  编码成 base64url 附加在 `voice` 参数后（`<voice_id>~s~<blob>`），适配器解码后还原；
  上游真正请求用的是清理后的音色 ID。
- `/v1/audio/speech` 的 `dto.AudioRequest` 现已增加 `voice_settings` 字段并原样转发上游，
  因此音色工坊可以直接在 OpenAI 形状的请求里带参数，不需要走兼容层。
- 音色工坊的「音色微调」面板把稳定性、相似度、风格、音色增强、语速保存在本地配置里，
  生成语音和游乐场自动朗读共用；参数不同会生成不同的缓存键，不会误命中旧音频。
- 克隆音色由 MiniMax 合成，**只接受 speed**（其余参数会被适配器过滤），工作台里对应的
  滑块会置灰，只保留语速可调。
- OpenAI 路径的顶层 `speed`（0.25–4）会被夹到 0.7–1.2 后同样生效。
- `language_code` 现在按请求生效，不再固定 `zh`；不传才回退默认值。

实测（17 字中文、eleven_v4）：`speed=0.7` → 5.33 秒 / 128,566 字节；
`speed=1.0` → 3.63 秒 / 58,141 字节；`speed=1.5` → 400
`speed must be between 0.7 and 1.2`。

### 上游音色库（已接入）

Vibi 公开文档（`https://vibi.pro/docs`）里还有两个 ElevenLabs 音色库接口，音色工坊的
「浏览音色库」弹窗直接调用它们，可选音色从内置 12 个扩展到官方预置 21 个 + 社区共享库：

| 接口 | 内容 |
|---|---|
| `GET /v1/default-voices` | ElevenLabs 官方预置音色，带 `preview_url`（实测返回全部 21 个，上游忽略 `page_size`） |
| `GET /v1/shared-voices` | ElevenLabs 社区音色库，支持搜索/分页/性别/语言筛选，每页最多 100 |

实现链路：

- 适配器新增 `GET /v1/voices/library?source=default|shared&search=&page=&page_size=`，
  把上游字段统一成与本地目录相同的形状（`voice_id/name/description/preview_url/labels/source`），
  并按查询串缓存 1 小时（上游失败时回退到过期结果），避免搜索框每次输入都打上游。
- New API 新增 `GET /api/user/voices/library`（会话鉴权），把请求转给同一个语音渠道；
  不暴露供应商 key。
- 前端弹窗支持预置/社区切换、搜索（350ms 防抖）、试听、分页「加载更多」；选中的音色
  以 `libraryVoice` 存在本地配置里，音色选择器会显示「来自音色库」分组，刷新后仍保留。
- 社区音色 ID 已实测可直接合成（`200` + MP3），无需先「添加到我的音色」；试听 URL 是
  上游公开 CDN，浏览器直接播放。上游走代理时偶发 SSL EOF，重新试听/重试即可。

上游**没有** ElevenLabs 的 Voice Design（用文字描述生成音色）接口，自定义音色的唯一路径
仍是上传样本克隆（`/v1/minimax/voices/clone`）。

### MiniMax 系统音色库（2026-11-03）

`GET /v1/minimax/system-voices` 是上游的 MiniMax 原生音色库（实测 669+ 个），与克隆音色
同属 MiniMax 通道，计费方式一致。已接入音色库弹窗的第三个标签页：

- 适配器 `source=minimax` 调上游 `?page=&page_size=&search=&language=`，把
  `voice_list` 规范化成 `voice_id/name/description/preview_url/labels/provider`。
  上游把语言、地区、性别、年龄、用途都塞在有序的 `tag_list` 里，适配器拆成
  `labels.language/accent/gender/age/use_case` 供前端标签格式化复用。
- **语言筛选必须传上游的完整标签**（`Chinese (Mandarin)`、`Cantonese`、`English`），
  传 `zh`/`cn` 会静默返回 0 条；性别上游不支持筛选，适配器在当前页做本地过滤。
- 系统音色 ID 是 15 位纯数字，适配器按 `^\d{10,20}$` 识别并自动切到
  `provider: "minimax"` + `speech-2.8-hd`，无需用户改模型名。
- 前端选中系统音色后会把该音色的语言标签作为 `language_code` 发送；适配器
  `normalize_language()` 接受短码或完整标签（`Chinese (Mandarin)` → `zh`），
  再交给上游。微调面板对这类音色只发送 `speed/pitch/vol`。
- 试听音频是上游 CDN 的 `sample_audio`，与 ElevenLabs 社区库一样浏览器直接播放。

### CapCut 系统音色与语言列表（2026-11-03）

`GET /v1/capcut/system-voices` 是上游的 CapCut 原生音色库，接入音色库弹窗的第四个标签页：

- 适配器把上游字段规范化成 `provider: "capcut"`、`preview_proxied: true`，语言短码
  （`zh`/`en`/`ja`…）转成与 MiniMax 一致的可读标签，供前端复用语言筛选。
- **CapCut 试听不能直接播放上游 URL**：上游要求带 `xi-api-key` 请求头，浏览器打不开。
  适配器新增 `capcut_preview()`，通过 `/v1/voices/preview?source=capcut&voice_id=&language=`
  取回音频后同源转发；New API 侧为 `GET /api/user/voices/preview`。
- CapCut 只接受 `speed`（0.5–2）与 `pitch`（-12–12），模型别名 `capcut`；
  其它 `voice_settings` 会被适配器过滤。
- `GET /v1/languages?provider=elevenlabs|minimax|capcut` 返回 `{code, name}` 列表，
  前端用它生成语言下拉框。`normalize_language()` 先查完整标签映射，再接受
  `[A-Za-z][A-Za-z-]{1,9}` 形式的短码，其它输入返回 400。

### 上游任务与高级语音工具（2026-11-03）

原始 Vibi TTS 历史、转写、配音、变声和对白接口仍读取**同一个供应商账户**，不能把这组
共享账户接口直接开放给普通用户。此处记录的是 2026-11-03 的管理端实现；2026-11-05
新增的 User Voice Jobs 是另外一层按 New API 用户归属和结算的任务，不访问其他用户的任务。
共享账户运维入口是侧边栏
**Admin → Voice Tools**（`/voice-tools`），前端页面为
`web/src/features/voice-tools/`，后端为 `controller/voice_tools.go`。

适配器路由：

| 用途 | 上游/适配器路由 | 说明 |
|---|---|---|
| TTS 历史 | `GET /v1/history?page=&page_size=` | 任务列表 |
| 任务详情 | `GET /v1/history/{id}` | 进度、结果、错误 |
| 重试 / 删除 | `POST /v1/history/{id}/retry`、`DELETE /v1/history/{id}` | 仅 TTS/配音/变声 |
| 结果文件 | `GET /v1/history/{id}/audio`、`/srt` | 音频与字幕 |
| 语音转写 | `POST /v1/speech-to-text`（multipart） | `file`、`language_code`、`diarize` |
| 转写任务 | `GET /v1/stt/tasks`、`GET /v1/stt/tasks/{id}` | 任务列表与详情 |
| AI 配音 | `POST /v1/aidubbing/upload/init|chunk|complete` | 分片上传，`chunk_size` 由 init 返回 |
| 配音任务 | `GET /v1/dubbing/tasks`、`/{id}`、`/{id}/audio`、`/{id}/srt`、`/{id}/retry`、`DELETE /{id}` | |
| 变声 | `POST /v1/voice-changer`（multipart） | `audio`、`voice_id`、`model_id`、`remove_background_noise` |
| 变声任务 | `GET /v1/changer/tasks`、`/{id}`、`/{id}/audio`、`/{id}/retry`、`DELETE /{id}` | |
| 多人对白 | `POST /v1/dialogue`（JSON） | `text`、`speakers{speaker:{provider,voice_id,model_id,language_code}}`、`pause_between_turns` |
| 语言列表 | `GET /v1/languages?provider=` | 与音色库共用 |
| 模型目录 | `GET /v1/models` | 上游 12 个模型的能力标记（TTS / 变声、最大字符数、计费系数） |

任务路由的 `.kind` 由 `TASK_ROUTES` 统一映射为 `list/detail/retry/delete/audio/srt/files`，
任务 ID 统一校验为 8–64 位 `[A-Za-z0-9_-]`；结果文件默认上限 512 MB，上传 64 MB。

New API 管理端（全部套 `AdminAuth`，挂在 `/api/user/voice-tools`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/history?kind=tts\|stt\|dubbing\|changer&page=&page_size=` | 任务列表 |
| GET | `/history/:id?kind=` | 任务详情 |
| GET | `/history/:id/audio\|srt?kind=` | 结果文件（流式转发） |
| POST | `/history/:id/retry?kind=` | 重试 |
| DELETE | `/history/:id?kind=` | 删除任务及文件 |
| GET | `/languages?provider=` | 语言列表 |
| GET | `/models` | 上游模型目录 |
| POST | `/stt`（multipart） | 转写 |
| POST | `/dubbing/upload/init` / `chunk` / `complete` | 配音上传与启动 |
| POST | `/changer`（multipart） | 变声 |
| POST | `/dialogue`（JSON） | 多人对白 |

实现要点：

- `voice_tools.go` 用独立的 15 分钟超时客户端转发大文件，上传时直接流式读
  `c.Request.Body` 并带上 `ContentLength`，不在内存里整块缓冲。
- `voiceToolChannel` 默认模型 `eleven-v4`，由渠道配置覆盖；接口只做代理，
  不写任务表、不扣配额，失败信息原样返回给管理员。
- 上游**没有**公开的余额接口：`/v1/me`、`/v1/usage`、`/v1/credits` 都 301 回官网，
  所以管理页不做“剩余额度”展示，只显示任务自带的 `credits_deducted`。
- 原有前端 `VoiceTools` 的 Shared account operations 标签仍是管理员工具：任务历史（分页、试听、字幕、重试、删除、
  转写文本）、语音转写、AI 配音（分片上传进度）、变声、多人对白
  （从 `Name: line` 脚本自动解析说话人，逐个配置音色）、模型目录。
  变声表单的模型下拉直接来自 `/v1/models` 中 `can_do_voice_conversion=true`
  的两项（`eleven_english_sts_v2`、`eleven_multilingual_sts_v2`）。

### 普通用户：My Tasks（2026-11-05）

Voice Tools 的 My Tasks 标签使用 New API 当前登录用户的任务记录，不查询 Vibi 共享账户的全局历史。Browser UI 创建请求走同源 session 路由；New API API Key 不会因此获得其他用户任务的访问权限。

| 用户任务 | 创建操作 | 完成后的主要附件 |
|---|---|---|
| Long TTS | 文本、启用的语音模型、provider 与音色 | 完整 MP3，可选 SRT |
| Dialogue | 多说话人脚本和各 speaker 的 provider、模型、音色及语言 | 合并 MP3，可选 SRT |
| STT | 音频文件、必填 language_code 和识别选项 | Transcript JSON、SRT、TXT、HTML 或 segmented JSON |
| Voice Changer | 源音频和 ElevenLabs 目标音色 | 变声 MP3 |
| AI Dubbing | 单个源音/视频、源/目标语言、provider 与目标音色 | MP3 或 MP4，以及可用的 SRT |

创建入口为 POST /pg/vibi/v1/voice-jobs/{tts|dialogue|stt|changer|dubbing}，使用网站登录 session；API 会先确认当前用户可用的模型、价格和安全预留额度。My Tasks 列表走 GET /api/user/voice-jobs/history，任务详情走 GET /api/user/voice-jobs/history/{task_id}；附件通过 GET /api/task/{task_id}/artifacts 获取。

完成或失败的 TTS、Dialogue、Voice Changer 和 Dubbing 任务可通过 POST /pg/vibi/v1/voice-jobs/{kind}/{task_id}/retry 重试；STT 没有重试操作，需重新提交一次转写。只有明确完成/失败的 owner 任务才能删除。Delete 先请求删除对应的 Vibi/adapter 任务；若上游删除失败，本地任务及其账单记录会保留。状态未知或供应商结果仍在核对中的任务禁止安全重试，以免重复提交付费请求。

额度会在提交前按 New API 当前价格和预算配置预留，终态再按 provider-reported usage 对账。Vibi credits_deducted 是上游计量值，不等同于用户的 New API quota；用户最终费用以任务记录的 quota 和现行模型价格为准。价格或安全预算未配置时，对应操作会显示不可用；STT 还需配置每秒 credits 预留，不能以零预算提交。

用户侧限制与额外输出：

- 文件上传上限为 64 MiB；Voice Changer 进一步限制为 50 MiB 和 300 秒；Dubbing 限制为 64 MiB 和 9000 秒，支持 MP3/WAV/AAC/M4A/MP4/MOV。Dubbing 源文件保留 24 小时，到期后重试需要重新上传。
- TTS 字符上限按模型不同设置（5,000–40,000 字符）。选中 export_transcript 时，本站会为 SRT 附加成本预留约 15%。Dialogue 当前不接受 export_transcript 字段。
- STT 的额外格式目前只开放 SRT、TXT、HTML 和 segmented JSON；普通 Transcript JSON 在任务结果中。额外格式要求 diarize=true 且 timestamps_granularity 为 word 或 character。PDF/DOCX 不作为普通用户输出格式，避免供应商接受任务后再异步失败。

## 音色工坊与自定义音色（2026-11-02）

侧边栏的「音色工坊」(`/voice-studio`) 是音色管理的独立页面：输入文本（上限 10,000 字），
选模型与音色，生成后可播放、下载、回看最近几条结果；下方列出所有预设与克隆音色，
可上传样本克隆、删除自己上传的音色、查看处理状态。「音色微调」面板提供稳定性、
相似度、风格、音色增强与语速五个 ElevenLabs 参数（克隆音色只有语速生效），
参数随音色选择保存在本地，游乐场朗读回复时复用；音色目录为空时会显示原因和「重试」。

游乐场保持纯聊天：模型选择器只列聊天模型（`purpose=chat` 已过滤 TTS 模型）。
聊天消息气泡上有「Read aloud」，另有「自动朗读回复」开关；音色在音色工坊里选，
两处共用同一份本地配置，所以工坊里选好的音色就是游乐场朗读用的音色。
如果聊天请求仍然指定了语音模型（例如升级前残留在 localStorage 的旧选择），
前端会直接提示并拒绝发送，后端 `playgroundRelay` 也会返回明确的 400，而不是上游的 `openai_error`。

### 请求路径

| 用途 | 路径 | 鉴权 |
|---|---|---|
| 语音合成 | `POST /pg/audio/speech` | 控制台会话（`UserAuth`），走正常计费 |
| 我的模型（语音） | `GET /api/user/models?purpose=audio` | 会话 |
| 音色目录 | `GET /api/user/voices?model=&group=` | 会话 |
| 音色库浏览 | `GET /api/user/voices/library?model=&group=&source=default\|shared\|minimax&search=&page=&gender=&language=` | 会话 |
| 克隆音色 | `POST /api/user/voices/clone`（multipart，≤32 MB） | 会话，`UserCriticalRateLimit` |
| 删除音色 | `DELETE /api/user/voices/:id` | 会话 |
| 重试克隆 | `POST /api/user/voices/:id/retry` | 会话 |

`/pg/audio/speech` 与 `/v1/audio/speech` 共用 `OpenaiTTSHandler`，区别只在鉴权：
前者用登录会话并自动扣费，后者用 API Token，因此不给用户单独发 key 也能在音色工坊里用。
`GetUserModels` 的 `purpose` 过滤支持 `chat` 与 `audio`；`audio` 只返回支持语音的模型。

### 自定义音色的实现要点

- 上游音色接口是 `/v1/minimax/voices/*`（Vibi 网页用的就是这套，未写进公开文档）。
  适配器新增 `GET /v1/voices`（预设 + 克隆合并）、`POST /v1/voices/clone`、
  `DELETE /v1/voices/{id}`、`POST /v1/voices/{id}/retry`，克隆与删除后立即失效 15 秒目录缓存。
- 克隆后的音色是 **MiniMax 通道**的，合成时必须带 `provider: "minimax"`、
  `model_id: "speech-2.8-hd"` 和两字母 `language_code`（如 `zh` / `en`），不能沿用
  ElevenLabs 的 `voice_settings`。适配器按 UUID 形态识别克隆音色并自动切换，
  对外仍然接受 `eleven-v4` 之类的模型名。
- 克隆状态 `processing → done / failed`，前端在还有处理中音色时每 4 秒刷新一次目录。
- 音色是**全局共享**的：`user_voices` 表只记录“谁传的”，所有登录用户都能选到已完成的克隆音色；
  删除/重试只允许上传者本人或管理员，未登记归属的历史音色仅管理员可动。
- 计费与 `/v1/audio/speech` 相同，按输入 Unicode 码点数计费；播放、下载不额外计费。

### 排障

```sh
# 适配器视角：预设 + 克隆
curl -s http://127.0.0.1:8090/v1/voices | head -c 400
# 上游克隆队列
curl -s -H "xi-api-key: $VIBI_API_KEY" https://api.vibi.pro/v1/minimax/voices/
```

克隆失败最常见的原因是样本太短或人声不明显（上游报 `No voice detected`）；
建议 10 秒以上、单人、无背景音乐的录音。

## 监控与告警（2026-11-01）

`anx-monitor.timer` 每 5 分钟运行 `scripts/monitor/anx_monitor.py`，读取 New API 的 SQLite
并检查本机服务；异常时通过管理员邮箱（QQ SMTP）发送告警，同类告警有冷却时间，避免轰炸。

| 指标 | 默认阈值 | 冷却 |
|---|---|---|
| 10 分钟新增用户 | ≥ 8 | 30 分钟 |
| 60 分钟新增用户 | ≥ 25 | 60 分钟 |
| 10 分钟语音调用 | ≥ 300 | 30 分钟 |
| 10 分钟错误数 / 错误率 | ≥ 25 条，或调用 ≥20 且错误率 ≥20% | 30 分钟 |
| 服务不在运行 | new-api / vibi-tts / vibi-eleven / nginx 任一非 active | 5 分钟 |
| 适配器或上游不可用 | healthz 失败或 `upstream_ok=false` | 5–10 分钟 |
| 根分区使用率 | ≥ 85% | 6 小时 |

每天 9:00 后首次运行会额外发送一条日报：用户总数、24 小时新增、1 小时调用/错误/活跃用户、
消耗配额的面值、热门模型、磁盘占用。

配置与验证：

```sh
# 收件人：默认取 storefront .env 的 ADMIN_EMAIL，也可在 /etc/anx-monitor.env 覆盖；多个地址用逗号分隔
echo 'ALERT_EMAIL=anxforever@qq.com' >> /etc/anx-monitor.env
# 阈值覆盖（同上文件）
# NEW_USERS_10M=8 NEW_USERS_60M=25 CALLS_10M=300 ERRORS_10M=25 DISK_PERCENT=85
python3 /opt/anx-monitor/anx_monitor.py --dry-run   # 只打印，不发信
python3 /opt/anx-monitor/anx_monitor.py --test      # 发测试邮件
systemctl list-timers anx-monitor.timer
```

实测：测试邮件已成功发送至 `anxforeverr@gmail.com`；首次 dry-run 指标
`calls_10m=5, active_users_10m=1, disk=58.8%`。

## ZPay 充值（2026-11-01）

复用旧商城 GATEWAYB 的商户号接入 New API 内置易支付（`submit.php`）：

- `PayAddress` = GATEWAYB 网关根地址，`EpayId` / `EpayKey` = 同一套 PID / 密钥
- `PayMethods` = 支付宝；`Price=1`、`USDExchangeRate=1`、`MinTopUp=1`、`CustomCallbackAddress=https://anxforever.shop`
- 合规确认标记 `payment_setting.compliance_*` 直接写入数据库（该接口只允许面板会话，不允许 access token）
- 金额语义：请求 amount 即人民币金额；支付 ¥ = amount，入账余额 = amount × 500000 配额 = ¥amount

实测：下单后网关 302 跳转 `https://api.z-pay.cn/pay.html` 收银台；伪造签名回调返回 `fail`，
合法签名回调返回 `success` 并加 500,000 配额，重复回调不重复加账。测试订单与配额已回滚。

## 登录页品牌面板与前端静态托管（2026-11-01）

登录/注册页直接复用 contest_hei 的浅海面板实现，而不是另做一套近似效果：

- `OceanBackdrop`：CSS mesh 兜底 + 三层漂移色团 + depth / sheen / sweep / grain，
  并尊重 `prefers-reduced-motion`；WebGL2 可用时懒加载 Paper Shaders 的 `MeshGradient`
  （distortion 0.9、swirl 0.6、speed 0.3、粒子上限 240 万像素）
- 布局照搬 contest_hei：居中 1120px 圆角卡片，左侧 1.06fr 品牌区、右侧 0.94fr 表单列；
  移动端隐藏左栏，表单自带返回首页入口
- 文案为 12 个中文音色、OpenAI/ElevenLabs 兼容接口与每 1000 字符起价；免登录试听，QQ 邮箱验证注册，无强制邀请码
- 源码：`auth-layout.tsx`、`ocean-backdrop.tsx`、`ocean-canvas.tsx`、`ocean-auth.css`；
  新增依赖 `@paper-design/shaders-react@0.0.82`

### 构建与部署

New API 二进制内嵌前端，但 nginx 实际托管的是 `/opt/new-api-web`（不是二进制里的内嵌资源）。
因此**只发二进制会出现「后端更新了、页面没更新」**；`scripts/deploy-seoul.ps1` 现在会同时：

1. 构建 `web/dist` 与 linux/amd64 二进制；
2. 把两者分别上传到 R2；
3. 在服务器上备份并替换 `/opt/new-api-web` 与 `/opt/new-api/new-api`；
4. 重启 new-api、健康检查、`nginx -t && systemctl reload nginx`。

```powershell
powershell -File scripts/deploy-seoul.ps1 -Note "what changed"
powershell -File scripts/deploy-seoul.ps1 -SkipWeb -Note "backend only"
powershell -File scripts/deploy-seoul.ps1 -Binary .\new-api-linux-amd64 -DryRun
```

手工兜底步骤（脚本不可用时）：

```sh
cd web && bun run build                 # 产物在 web/dist
tar -czf /tmp/web-dist.tar.gz -C web/dist .
# 上传到任意临时 HTTPS 位置，服务器下载后校验 sha256
tar -xzf /tmp/web-dist.tar.gz -C /opt/new-api-web
nginx -t && systemctl reload nginx
```

nginx 配置（`/etc/nginx/sites-available/anxforever.shop`）要点：

| 路径 | 去向 |
|---|---|
| `/static/` | 本地 `/opt/new-api-web` 静态文件，30 天 immutable |
| `/api/`、通用 `/v1/`、`/v1beta/`、`/pg/`、`/mj/`、`/suno/`、`/kling/` | `127.0.0.1:3000` New API；以下精确匹配路由优先 |
| `/v1/models` | 单独使用 `xi-api-key` 的 GET → `8091`；其他原有协议 → `3000` |
| `/v1/text-to-speech/`、`/v1/voices`、`/v1/voices/`、`/v2/voices` | `127.0.0.1:8091` ElevenLabs 兼容层 |
| `/v1/audio/voices` | `127.0.0.1:8090` 适配器 |
| `/voices`、`/voices/previews/` | `/opt/anx-sound` 试听页与音频 |
| 其它 | `try_files $uri /index.html` SPA 回退 |

历史回归记录（2026-11-01，以下包名、模型数和支付结果是当时状态，不代表本次验收）：
首页加载新包 `index.8d4e35f02e.js`；`/sign-in` 的 canvas 已挂载且 CSS 兜底存在；
`/api/status` 200；`/v1/models` 13 个；语音调用 200；`/v1/voices` 200；试听 MP3 正常；
充值下单返回 `zpayz.cn/submit.php`；伪造回调返回 `fail`。
旧配置备份在 `/root/anxforever.shop.bak-<时间戳>`，前端旧产物备份在 `/opt/new-api-web.bak-<时间戳>`。

## 站点检查修正（2026-11-01）

- 试听导航改为完整页面导航：原 SPA 链接进入 `/voices` 会呈现 404，静态试听页和音频本身正常。
- 语音卡片、表格、详情页显示单一输入字符单价，每 1000 字符；不再展示错误的输出 Token 费用。Gemini 的 ¥0.044/次计费独立显示。
- 语音 API 示例使用 `/v1/audio/speech`，兼容别名明确映射；公开入口说明移除没有当前在售模型对应的协议推荐。
- 邀请奖励在事务内原子占用名额：第十次仍有双方奖励，第十一次仅普通注册赠送；额度上限/数据库错误不再被当成邀请满额吞掉。发奖日志使用真实已提交金额。
- 单笔 301125 配额的邀请奖励可以全额转入余额，取消满一单位余额的门槛；转入成功后同步额度缓存，失败不改变钱包。
- 实测 7 字符语音：v4 首次与缓存命中各扣 843 配额，v4-turbo 各扣 422 配额；同音频哈希证实命中缓存，不能宣传“缓存免费”。
- 修复别名计数差异：同一 7 字符输入，`gpt-4o-mini-tts` 原先误按 5 token 扣 301 配额；显式映射与预扣前计数修正后，与 `tts-1` 一样按 7 字符扣 422 配额，`tts-1-hd` 扣 843 配额。
- 隔离实例通过真实 HTTP 注册第十/第十一位用户，分别到账 903375 / 602250；单笔 301125 转入成功，重复转入被拒，实时余额正确。测试使用独立数据库，不写真实用户数据。
- 宣传图使用浅白雾面风格，重点是每 1000 字符价格、注册赠约 5000 标准档字符和约 18 分钟音频；时长明确按约 280 中文字符/分钟估算，二维码指向免费试听页。

## 音色工坊交互升级（2026-11-02）

- 下拉框显示名：Base UI 的 `SelectValue` 只从 `items` 映射取标签，不读已挂载的选项；
  音色/模型/分组三个下拉补上 `items` 后，触发框不再显示原始 UUID。
- 模型能力矩阵（`lib/voice/voice-model-capabilities.ts`）：
  `eleven-v4` / `v4-turbo` / `tts-1` 系列只保留稳定性与相似度；
  `eleven-v3` 支持风格与语速；Flash/Turbo 为低延迟会弱化部分表现参数。
  UI 会禁用模型不支持的滑杆并给出对应提示，避免"调了没效果"。
- **音频标签：2026-11-27 复测确认可用（覆盖 2026-11-17 的旧结论）**：在 `eleven-v4` +
  官方克隆上，方括号标签会改变表演——同一句 `[laughs]` 从 2.48s 变成 3.28s，
  `[whispers]` 把响度从 -11.6 LUFS 压到 -20.2 LUFS；中文别名 `[笑]` 与 `[laughs]`
  的输出逐字节相同，说明适配器会先规范化成英文再提交。站内只把 `AUDIO_TAG_ALIASES`
  里的方括号当标签，`[旁白]` 之类仍按正文处理；带标签文本路由到官方 API，标准
  （MiniMax）音色带标签返回 400。标签字符照常计费，一句 1–2 个足够；v3 / v4 /
  v4-turbo 支持，flash / turbo-v2.5 / multilingual-v2 不保证。
  2026-11-17 的“上游静默删除标签”是当时非 v4 官方路径的结论，已不适用；能力矩阵
  与模型文案是否恢复由产品决定，恢复前按本节复测。
- **官方克隆口音标签（2026-11-27）**：克隆时可带 `language_tag` / `gender` / `accent`，
  站内保存到 `user_voices.accent` 并在卡片展示；适配器在克隆建完后调
  `POST /v1/voices/{voice_id}/edit`（multipart：`name` + JSON 字符串 `labels`）把
  label 写到 ElevenLabs。写标签失败只记日志，不影响已创建的克隆。标签是元数据，
  不改变克隆出来的声音。
- 克隆音色（MiniMax）新增音调 `pitch`（-12~12）与音量 `vol`（0.1~2）滑杆；
  前端只在选中克隆音色时发送这三个字段，ElevenLabs 音色仍发完整的 `voice_settings`。
- 朗读范围 `speechFilter`：全部文本 / 只读引号内台词 / 忽略 `*动作描写*` / 两者叠加。
  仅作用于聊天朗读（自动朗读与消息喇叭按钮），工坊生成不受影响；参数随音色保存在 localStorage。
- 音色库共享库新增性别与语言筛选（`gender=female|male`、`language=en|zh|...`），
  预置库不发送这两个参数；面板与适配器的 `library()` 已支持，属于纯前端补齐。
- 本次只发布 `web/dist`，`new-api` 未重启；构建产物入口 `index.92b690c8dd.js`（随后续发布变化）。

## 音色库提速与汉化、旧功能下线（2026-11-02 第二轮）

- 实测适配器冷加载：预置库 3–6 秒、社区库 10–12 秒。三处一起改：
  适配器 `LIBRARY_TIMEOUT` 10→25 秒、`LIBRARY_CACHE_TTL` 300→3600 秒，并在上游失败时
  返回过期缓存（过期列表也好过空选择器）；前端 `staleTime` 1 小时、`gcTime` 4 小时；
  工坊挂载即预取预置库，弹窗打开时后台预取社区第一页。命中缓存后实测 2 ms。
- 音色标签汉化：`lib/voice/voice-library-labels.ts` 把上游 token（`young`、
  `american`、`narrative_story` 等）映射成「女声 · 青年 · 美式口音 · 英语 · 旁白」，
  性别/年龄/口音/语言/用途五类；未知 token 会被拆词首字母大写兜底，不再漏 snake_case。
- 下线兑换码与邀请码：删除 `features/redemption-codes`、`features/invitation-codes` 及对应路由、
  侧边栏入口、钱包「有兑换码？」区块、注册邀请码字段/开关、旧路由 `/console/redemption` 映射。
  后端接口与数据表未动（新站注册开关 `register_invitation_code_enabled` 本就是 false），
  只是前端不再暴露入口。后台 `/channels` 渠道管理保留，因为当前语音/对话上游仍靠它路由。
- 验证：`bunx vitest run` 38 个文件 / 205 条全过，`tsgo -b` 与 oxlint 干净；
  仅发布 `web/dist`，入口 `index.183661dcec.js`，`new-api` 未重启，适配器仅重启 `vibi-tts`。
