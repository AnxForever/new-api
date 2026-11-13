#!/usr/bin/env python3
"""Run the assistant regression questions against a live deployment.

Each question is one POST /api/assistant/chat call. The script records the
reviewed sources the assistant attached, the answer text and the terminal
reason, then checks the expectations in questions.json. It exits non-zero when
any case fails, so it can gate a deploy or a prompt change.

Credentials are supplied as a sessions file: one JSON object per line, either
{"authorization": "Bearer ..."} for an access token, or
{"cookie": "new_api_refresh=..."} for a browser session. Rotate sessions
because /api/assistant/chat is limited to 20 questions per user per 20 minutes
and 20 per day.
"""

import argparse
import json
import pathlib
import sys
import time
import urllib.error
import urllib.request


def load_json(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def load_sessions(path):
    sessions = []
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            sessions.append(json.loads(line))
    if not sessions:
        raise SystemExit("sessions file has no usable entries")
    return sessions


def event_payloads(response):
    """Yield (event, parsed_data) tuples from an SSE response."""
    event, data_lines = None, []
    for raw in response:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if not line:
            if event and data_lines:
                try:
                    yield event, json.loads("\n".join(data_lines))
                except json.JSONDecodeError:
                    yield event, None
            event, data_lines = None, []
            continue
        if line.startswith(":"):
            continue
        field, _, value = line.partition(":")
        if value.startswith(" "):
            value = value[1:]
        if field == "event":
            event = value
        elif field == "data":
            data_lines.append(value)


def ask(base_url, session, question, timeout):
    result = {"http": 0, "sources": [], "text": "", "finish": "", "error": ""}
    body = json.dumps({"messages": [{"role": "user", "content": question}]}).encode()
    request = urllib.request.Request(
        base_url.rstrip("/") + "/api/assistant/chat", data=body, method="POST"
    )
    request.add_header("Content-Type", "application/json")
    request.add_header("Accept", "text/event-stream")
    if session.get("cookie"):
        request.add_header("Cookie", session["cookie"])
    if session.get("authorization"):
        request.add_header("Authorization", session["authorization"])

    try:
        response = urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as error:
        result["http"] = error.code
        result["error"] = error.read(4096).decode("utf-8", "replace")
        return result
    except urllib.error.URLError as error:
        result["error"] = f"transport: {error.reason}"
        return result

    with response:
        result["http"] = response.status
        content_type = response.headers.get("Content-Type", "")
        if "text/event-stream" not in content_type:
            result["error"] = "response was not SSE"
            result["text"] = response.read(4096).decode("utf-8", "replace")
            return result
        for event, data in event_payloads(response):
            if event == "sources" and isinstance(data, dict):
                result["sources"] = [
                    item.get("id")
                    for item in data.get("sources") or []
                    if isinstance(item, dict) and item.get("id")
                ]
            elif event == "delta" and isinstance(data, dict):
                result["text"] += data.get("text") or data.get("message_key") or ""
            elif event == "done" and isinstance(data, dict):
                result["finish"] = data.get("finish_reason", "")
            elif event == "assistant_error" and isinstance(data, dict):
                result["error"] = data.get("code") or "assistant_error"
    return result


def evaluate(case, result):
    problems = []
    if result["http"] != 200:
        problems.append(f"http={result['http']}")
    if result["error"]:
        problems.append(f"error={result['error']}")
    expected_finish = case.get("expect_finish", "stop")
    if result["finish"] != expected_finish:
        problems.append(f"finish={result['finish'] or 'none'}")
    expected_sources = [item for item in case.get("expect_sources") or [] if item]
    if expected_sources and not set(expected_sources) & set(result["sources"]):
        problems.append("missing expected source")
    for phrase in case.get("forbid") or []:
        if phrase and phrase in result["text"]:
            problems.append(f"forbidden {phrase!r}")
    return problems


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, help="e.g. https://anxforever.shop")
    parser.add_argument("--sessions", required=True, help="file with one JSON credential per line")
    parser.add_argument(
        "--questions",
        default=str(pathlib.Path(__file__).with_name("questions.json")),
    )
    parser.add_argument("--timeout", type=float, default=120.0)
    parser.add_argument("--pause", type=float, default=1.0, help="seconds between questions")
    parser.add_argument("--only", action="append", default=[], help="run only these case ids")
    args = parser.parse_args()

    cases = load_json(args.questions)
    if args.only:
        cases = [case for case in cases if case.get("id") in args.only]
    sessions = load_sessions(args.sessions)

    failures = 0
    for index, case in enumerate(cases):
        session = sessions[index % len(sessions)]
        started = time.monotonic()
        result = ask(args.base_url, session, case["question"], args.timeout)
        elapsed = time.monotonic() - started
        problems = evaluate(case, result)
        status = "PASS" if not problems else "FAIL"
        preview = result["text"].replace("\n", " ")[:80]
        sources = ",".join(result["sources"]) or "-"
        print(f"[{status}] {case['id']:<16} {elapsed:5.1f}s sources={sources} {preview}")
        for problem in problems:
            print(f"       - {problem}")
        if problems:
            failures += 1
        if args.pause and index + 1 < len(cases):
            time.sleep(args.pause)

    total = len(cases)
    print(f"\n{total - failures}/{total} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
