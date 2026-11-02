#!/usr/bin/env python3
"""Move New API users out of groups that can no longer serve requests.

A group is usable when it has a GroupRatio entry or at least one enabled
ability (channel). Users left in any other group can still sign in, but every
relay request fails with "no available channel".

The script is idempotent: run it once per deployment, or whenever the monitor
reports invalid user groups. It backs up the SQLite database before writing.

    python3 repair_user_groups.py --dry-run
    python3 repair_user_groups.py
    python3 repair_user_groups.py --db /opt/new-api/data/new-api.db --target default

Only SQLite deployments are supported (the same database anx_monitor.py reads).
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
import time
from pathlib import Path

DB_DEFAULT = Path("/opt/new-api/data/new-api.db")


def option(con: sqlite3.Connection, key: str) -> str:
    row = con.execute("select value from options where key=?", (key,)).fetchone()
    return str(row[0]) if row and row[0] is not None else ""


def priced_groups(con: sqlite3.Connection) -> set[str]:
    raw = option(con, "GroupRatio") or option(con, "group_ratio_setting.group_ratio")
    if not raw:
        return set()
    try:
        return set(json.loads(raw))
    except (TypeError, ValueError):
        return set()


def routable_groups(con: sqlite3.Connection) -> set[str]:
    return {
        row[0]
        for row in con.execute(
            'select distinct "group" from abilities where enabled=1'
        ).fetchall()
        if row[0]
    }


def user_groups(con: sqlite3.Connection) -> list[tuple[str, int]]:
    return [
        (str(group or ""), int(count))
        for group, count in con.execute(
            'select "group", count(*) from users group by "group" order by 2 desc'
        ).fetchall()
    ]


def choose_target(
    priced: set[str], configured: str, requested: str
) -> str:
    if requested:
        if requested not in priced:
            raise SystemExit(f"目标分组 {requested!r} 不在 GroupRatio 中: {sorted(priced)}")
        return requested
    if configured and configured in priced:
        return configured
    if "default" in priced:
        return "default"
    if priced:
        return sorted(priced)[0]
    raise SystemExit("GroupRatio 为空，无法确定目标分组")


def backup(con: sqlite3.Connection, db: Path) -> Path:
    stamp = time.strftime("%Y%m%d-%H%M%S")
    target = db.with_name(f"{db.name}.bak-groups-{stamp}")
    dst = sqlite3.connect(target)
    try:
        con.backup(dst)
    finally:
        dst.close()
    return target


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=str(DB_DEFAULT))
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--no-backup", action="store_true")
    parser.add_argument("--target", default="", help="目标分组，默认取站点默认分组")
    args = parser.parse_args()

    db = Path(args.db)
    if not db.exists():
        raise SystemExit(f"数据库不存在: {db}")

    con = sqlite3.connect(f"file:{db}?mode=rw", uri=True, timeout=15)
    con.execute("pragma busy_timeout=10000")
    try:
        priced = priced_groups(con)
        if not priced:
            raise SystemExit("options 里没有可用的 GroupRatio，拒绝改动")
        routable = routable_groups(con)
        configured = option(con, "general_setting.default_user_group")
        target = choose_target(priced, configured, args.target)

        before = user_groups(con)
        invalid = [
            (group, count)
            for group, count in before
            if group.strip() not in priced and group.strip() not in routable
        ]
        default_invalid = bool(configured) and configured not in priced

        summary = {
            "db": str(db),
            "dry_run": args.dry_run,
            "priced_groups": sorted(priced),
            "routable_groups": sorted(routable),
            "configured_default": configured,
            "target": target,
            "users_before": before,
            "invalid_groups": invalid,
            "default_option_invalid": default_invalid,
        }

        if args.dry_run or (not invalid and not default_invalid):
            print(json.dumps(summary, ensure_ascii=False, indent=2))
            return 0

        if not args.no_backup:
            summary["backup"] = str(backup(con, db))

        moved = 0
        with con:
            if invalid:
                names = [group for group, _ in invalid]
                placeholders = ",".join("?" for _ in names)
                cur = con.execute(
                    f'update users set "group"=? where "group" in ({placeholders})',
                    [target, *names],
                )
                moved = cur.rowcount
            if default_invalid:
                con.execute(
                    "update options set value=? where key='general_setting.default_user_group'",
                    (target,),
                )

        summary["moved_users"] = moved
        summary["users_after"] = user_groups(con)
        summary["default_after"] = option(con, "general_setting.default_user_group")
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        if moved:
            print(
                "用户分组已修正；new-api 会缓存用户分组，请重启 new-api "
                "(systemctl restart new-api) 或等待下一次缓存同步。",
                file=sys.stderr,
            )
        return 0
    finally:
        con.close()


if __name__ == "__main__":
    raise SystemExit(main())
