#!/usr/bin/env python3
"""Generate the voice preview MP3s served under /voices/previews/.

Runs on the host next to the adapter, calls it directly (no billing) and writes
one file per catalog voice. Existing files are kept so re-runs are cheap.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import time
import urllib.error
import urllib.request

SAMPLE = "你好呀，今天想和你聊聊天，可以陪我一会儿吗？"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--adapter", default="http://127.0.0.1:8090")
    parser.add_argument("--out", default="/opt/anx-sound/previews")
    parser.add_argument("--model", default="eleven-v4-turbo")
    args = parser.parse_args()

    outdir = pathlib.Path(args.out)
    outdir.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(args.adapter + "/v1/voices", timeout=15) as resp:
        voices = json.load(resp)["voices"]

    for voice in voices:
        target = outdir / f"{voice['voice_id']}.mp3"
        if target.exists() and target.stat().st_size > 1000:
            print("skip", voice["aliases"][0])
            continue
        body = json.dumps(
            {"model": args.model, "input": SAMPLE, "voice": voice["voice_id"]}
        ).encode()
        request = urllib.request.Request(
            args.adapter + "/v1/audio/speech",
            data=body,
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=180) as resp:
                audio = resp.read()
        except urllib.error.HTTPError as exc:
            print("fail", voice["aliases"][0], exc.code, exc.read()[:80])
            continue
        target.write_bytes(audio)
        print("ok", voice["aliases"][0], voice["voice_id"], len(audio))
        time.sleep(0.5)
    print("files", len(list(outdir.glob("*.mp3"))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
