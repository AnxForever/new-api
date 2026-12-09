#!/usr/bin/env python3
"""Manage the Fish web-credit adapter account file without printing secrets."""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import pathlib
import re
import tempfile
import time

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
ENV_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
MAX_CONCURRENCY = 1024
MAX_CREDIT_RESERVE = 2**53 - 1


def load(path: pathlib.Path) -> dict:
    if not path.exists():
        return {"version": 1, "accounts": []}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("accounts"), list):
        raise SystemExit("account file must contain version=1 and an accounts list")
    return data


def save(path: pathlib.Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".accounts-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        with contextlib.suppress(OSError):
            os.chmod(path, 0o600)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def find(data: dict, account_id: str) -> dict:
    for account in data["accounts"]:
        if account.get("id") == account_id:
            return account
    raise SystemExit(f"account not found: {account_id}")


def acquire_lock(path: pathlib.Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    handle = open(lock_path, "a+b")
    if os.path.getsize(lock_path) == 0:
        handle.seek(0)
        handle.write(b"0")
        handle.flush()
    deadline = time.monotonic() + 10
    while True:
        try:
            handle.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return handle
        except OSError:
            if time.monotonic() >= deadline:
                handle.close()
                raise SystemExit(f"timed out waiting for account file lock: {lock_path}")
            time.sleep(0.05)


def release_lock(handle) -> None:
    handle.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", type=pathlib.Path, required=True)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list")

    add = sub.add_parser("add")
    add.add_argument("--id", required=True)
    add.add_argument("--token-file", type=pathlib.Path)
    add.add_argument("--team-file", type=pathlib.Path)
    add.add_argument("--token-env")
    add.add_argument("--team-env")
    add.add_argument("--max-concurrency", type=int, default=1)
    add.add_argument("--credit-reserve", type=int, default=0)
    add.add_argument("--disabled", action="store_true")

    remove = sub.add_parser("remove")
    remove.add_argument("--id", required=True)

    enable = sub.add_parser("enable")
    enable.add_argument("--id", required=True)
    disable = sub.add_parser("disable")
    disable.add_argument("--id", required=True)

    args = parser.parse_args()
    lock = acquire_lock(args.file)
    try:
        return run_locked(args)
    finally:
        release_lock(lock)


def run_locked(args) -> int:
    data = load(args.file)

    if args.command == "list":
        rows = []
        for account in data["accounts"]:
            source = "env" if account.get("token_env") else "file" if account.get("token_file") else "literal"
            rows.append({
                "id": account.get("id"),
                "enabled": account.get("enabled", True),
                "max_concurrency": account.get("max_concurrency", 1),
                "credit_reserve": account.get("credit_reserve", 0),
                "credential_source": source,
            })
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return 0

    if args.command == "add":
        if not ID_RE.fullmatch(args.id):
            raise SystemExit("invalid account id")
        if any(account.get("id") == args.id for account in data["accounts"]):
            raise SystemExit(f"account already exists: {args.id}")
        if not 1 <= args.max_concurrency <= MAX_CONCURRENCY:
            raise SystemExit(f"max-concurrency must be between 1 and {MAX_CONCURRENCY}")
        if not 0 <= args.credit_reserve <= MAX_CREDIT_RESERVE:
            raise SystemExit(f"credit-reserve must be between 0 and {MAX_CREDIT_RESERVE}")
        if not (args.token_file or args.token_env) or not (args.team_file or args.team_env):
            raise SystemExit("provide both token and team credentials via files or environment variable names")
        for name, value in (("token-env", args.token_env), ("team-env", args.team_env)):
            if value is not None and not ENV_RE.fullmatch(value):
                raise SystemExit(f"{name} must be an environment variable name")
        credential_fields = {
            "token_file": args.token_file,
            "team_file": args.team_file,
            "token_env": args.token_env,
            "team_env": args.team_env,
        }
        if not any(credential_fields.values()):
            raise SystemExit("provide token/team via files or environment variable names")
        account = {
            "id": args.id,
            "enabled": not args.disabled,
            "max_concurrency": args.max_concurrency,
            "credit_reserve": args.credit_reserve,
        }
        for key, value in credential_fields.items():
            if value is not None:
                account[key] = str(value.resolve()) if isinstance(value, pathlib.Path) else value
        data["accounts"].append(account)
    elif args.command == "remove":
        if len(data["accounts"]) <= 1:
            raise SystemExit("account file must retain at least one account")
        data["accounts"] = [account for account in data["accounts"] if account.get("id") != args.id]
    elif args.command in ("enable", "disable"):
        find(data, args.id)["enabled"] = args.command == "enable"
    else:
        raise SystemExit(f"unsupported command: {args.command}")

    save(args.file, data)
    print(f"saved {len(data['accounts'])} account(s) to {args.file}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
