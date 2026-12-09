#!/usr/bin/env python3
"""Create or update the New API channel for the Fish web-credit adapter.

Dry-run is the default. Nothing is sent until --apply is passed.
"""
from __future__ import annotations

import argparse
import ipaddress
import json
import pathlib
import sys
import urllib.error
import urllib.request


def read_secret(path: pathlib.Path) -> str:
    value = path.read_text(encoding="utf-8").strip()
    if not value:
        raise SystemExit(f"secret file is empty: {path}")
    return value


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--api-base", required=True, help="New API origin, for example https://11lab.cn")
    parser.add_argument("--admin-token-file", type=pathlib.Path, required=True)
    parser.add_argument("--service-token-file", type=pathlib.Path, required=True)
    parser.add_argument("--adapter-base", default="http://127.0.0.1:8321")
    parser.add_argument("--group", default="fish-web")
    parser.add_argument("--models", default="fish-web-tts,drama-3,s3-pro")
    parser.add_argument("--channel-id", type=int)
    parser.add_argument("--name", default="Fish Web Pool")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    parsed = urllib.parse.urlsplit(args.api_base)
    if parsed.scheme != "https":
        try:
            loopback = ipaddress.ip_address(parsed.hostname or "").is_loopback
        except ValueError:
            loopback = (parsed.hostname or "").lower() == "localhost"
        if parsed.scheme != "http" or not loopback:
            raise SystemExit("--api-base must use HTTPS except for loopback development endpoints")

    admin_token = read_secret(args.admin_token_file)
    service_token = read_secret(args.service_token_file)
    channel = {
        "name": args.name,
        "type": 1,
        "key": service_token,
        "base_url": args.adapter_base.rstrip("/"),
        "models": args.models,
        "group": args.group,
        "param_override": json.dumps({"response_format": "mp3"}, separators=(",", ":")),
        "status": 1,
    }
    if args.channel_id is not None:
        channel["id"] = args.channel_id
        channel.pop("status", None)
        payload = channel
        method = "PUT"
        path = "/api/channel/"
    else:
        payload = {"mode": "single", "channel": channel}
        method = "POST"
        path = "/api/channel/"

    redacted = json.loads(json.dumps(payload))
    if args.channel_id is None:
        redacted["channel"]["key"] = "***"
    else:
        redacted["key"] = "***"
    print(json.dumps({"method": method, "url": args.api_base.rstrip("/") + path, "payload": redacted}, ensure_ascii=False, indent=2))
    if not args.apply:
        print("dry-run only; pass --apply to send the request")
        return 0

    request = urllib.request.Request(
        args.api_base.rstrip("/") + path,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        method=method,
        headers={
            "Authorization": "Bearer " + admin_token,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(request, timeout=30) as response:
            body = response.read()
    except urllib.error.HTTPError as exc:
        print(f"New API returned HTTP {exc.code}", file=sys.stderr)
        print(exc.read().decode("utf-8", "replace")[:2000], file=sys.stderr)
        return 1
    text = body.decode("utf-8", "replace")
    try:
        result = json.loads(text)
    except ValueError:
        result = None
    if not isinstance(result, dict) or result.get("success") is not True:
        print(text[:4000] or "New API returned no success response", file=sys.stderr)
        return 1
    print(text[:4000])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
