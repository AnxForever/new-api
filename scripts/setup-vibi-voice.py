#!/usr/bin/env python3
"""Wire the Vibi voice adapter into a New API instance.

Creates (or reuses) an OpenAI-type channel that points at cmd/vibi-tts, then
merges the per-model character pricing into ModelRatio/AudioRatio and sets the
signup trial quota. Idempotent: rerunning updates the same channel by name and
never duplicates option keys.

Example:
  python scripts/setup-vibi-voice.py --base http://127.0.0.1:3000 \
      --token "$ACCESS_TOKEN" --user-id 1 \
      --shim http://127.0.0.1:8090 --v4-price 80 --turbo-price 45
"""

import argparse
import json
import sys
import urllib.error
import urllib.request

# Text-to-speech models only; the upstream's *_sts_v2 entries are voice changers.
CHANNEL_NAME = "vibi-tts"
STANDARD_MODELS = [
    "eleven-v4",
    "eleven-v3",
    "eleven-multilingual-v2",
    "eleven-storytel-v2",
]
HALF_PRICE_MODELS = [
    "eleven-v4-turbo",
    "eleven-v3-conversational",
    "eleven-flash-v2.5",
    "eleven-turbo-v2.5",
    "eleven-turbo-v2",
    "eleven-flash-v2",
]
MODELS = ",".join(STANDARD_MODELS + HALF_PRICE_MODELS)
DEFAULT_QUOTA_PER_UNIT = 500000


def call(base, token, user_id, method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    request = urllib.request.Request(
        base.rstrip("/") + path,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "New-Api-User": str(user_id),
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", "replace")[:400]
        raise SystemExit(f"{method} {path} -> {error.code}: {body}")


def ratios_for(cny_per_million_chars, price, quota_per_unit):
    """ModelRatio so that quota/QuotaPerUnit matches the CNY shelf price.

    New API bills 1 quota unit per character at ratio 1; USD per 1K characters
    is ratio/500 (1K tokens / QuotaPerUnit 500000). Ignore quota_per_unit here:
    it is already baked into that 500 constant.
    """
    del quota_per_unit
    return cny_per_million_chars / (2 * price)


def merge_json_option(current, additions):
    existing = json.loads(current) if current else {}
    existing.update(additions)
    return json.dumps(existing, ensure_ascii=False, separators=(",", ":"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True, help="New API origin, e.g. http://127.0.0.1:3000")
    parser.add_argument("--token", required=True, help="admin access token (Authorization: Bearer)")
    parser.add_argument("--user-id", required=True, help="admin user id (New-Api-User header)")
    parser.add_argument("--shim", default="http://127.0.0.1:8090", help="vibi-tts origin")
    parser.add_argument("--shim-key", default="vibi-tts", help="placeholder key stored in the channel")
    parser.add_argument("--v4-price", type=float, default=80.0, help="retail CNY per 1M chars for eleven-v4")
    parser.add_argument("--turbo-price", type=float, default=45.0, help="retail CNY per 1M chars for eleven-v4-turbo")
    parser.add_argument("--new-user-quota", type=int, default=602250, help="signup trial quota")
    args = parser.parse_args()

    options = call(args.base, args.token, args.user_id, "GET", "/api/option/")
    if not options.get("success"):
        raise SystemExit("cannot read options: " + json.dumps(options, ensure_ascii=False))
    values = {item["key"]: item["value"] for item in options["data"]}

    price = float(values.get("Price", 7.3))
    quota_per_unit = float(values.get("QuotaPerUnit", DEFAULT_QUOTA_PER_UNIT))
    ratio_v4 = ratios_for(args.v4_price, price, quota_per_unit)
    ratio_turbo = ratios_for(args.turbo_price, price, quota_per_unit)

    channels = call(args.base, args.token, args.user_id, "GET", "/api/channel/?p=0&page_size=100")
    if not channels.get("success"):
        raise SystemExit("cannot list channels: " + json.dumps(channels, ensure_ascii=False))
    page = channels["data"] or {}
    items = page.get("items") if isinstance(page, dict) else page
    existing = next((c for c in items or [] if c.get("name") == CHANNEL_NAME), None)

    channel_payload = {
        "name": CHANNEL_NAME,
        "type": 1,
        "key": args.shim_key,
        "base_url": args.shim.rstrip("/"),
        "models": MODELS,
        "group": "default",
    }
    if existing:
        # The update endpoint rejects a status field; enablement is separate.
        result = call(args.base, args.token, args.user_id, "PUT", "/api/channel/", {**channel_payload, "id": existing["id"]})
        action = f"updated channel {existing['id']}"
    else:
        result = call(args.base, args.token, args.user_id, "POST", "/api/channel/", {
            "mode": "single",
            "channel": {**channel_payload, "status": 1},
        })
        action = "created channel"
    if not result.get("success"):
        raise SystemExit(f"{action} failed: " + json.dumps(result, ensure_ascii=False))

    standard = {model: round(ratios_for(args.v4_price, price, quota_per_unit), 6) for model in STANDARD_MODELS}
    half = {model: round(ratios_for(args.turbo_price, price, quota_per_unit), 6) for model in HALF_PRICE_MODELS}
    ratios = {**standard, **half}
    updates = {
        "ModelRatio": merge_json_option(values.get("ModelRatio"), ratios),
        "AudioRatio": merge_json_option(values.get("AudioRatio"), {model: 0 for model in ratios}),
        "QuotaForNewUser": str(args.new_user_quota),
    }
    for key, value in updates.items():
        saved = call(args.base, args.token, args.user_id, "PUT", "/api/option/", {"key": key, "value": value})
        if not saved.get("success"):
            raise SystemExit(f"updating {key} failed: " + json.dumps(saved, ensure_ascii=False))

    print(json.dumps({
        "channel": CHANNEL_NAME,
        "action": action,
        "models": MODELS,
        "shim": args.shim.rstrip("/"),
        "price_cny_per_m_chars": {"eleven-v4": args.v4_price, "eleven-v4-turbo": args.turbo_price},
        "model_ratio": {"eleven-v4": round(ratio_v4, 6), "eleven-v4-turbo": round(ratio_turbo, 6)},
        "audio_ratio": {"eleven-v4": 0, "eleven-v4-turbo": 0},
        "new_user_quota": args.new_user_quota,
        "assumed_price_option": price,
        "assumed_quota_per_unit": quota_per_unit,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.exit(main())
