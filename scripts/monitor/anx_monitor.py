#!/usr/bin/env python3
"""Lightweight monitoring and alerting for the Anx voice site.

Runs from a systemd timer every five minutes. It reads the New API SQLite
database, checks local services and the TTS adapter health, and emails the admin
when something needs attention. Alerts are de-duplicated with cooldowns.
"""

from __future__ import annotations

import copy
import json
import os
import re
import shutil
import smtplib
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from email.message import EmailMessage
from pathlib import Path

DB = Path("/opt/new-api/data/new-api.db")
STATE = Path("/var/lib/anx-monitor/state.json")
LOGFILE = Path("/var/log/anx-monitor.log")
ENV_FILE = Path("/etc/anx-monitor.env")
STOREFRONT_ENV = Path("/opt/anx/services/storefront/.env")
# 适配器的 EnvironmentFile；告警正文要描述它真实的行为，所以直接读它的开关，
# 不再让运维在 /etc/anx-monitor.env 里维护第二份同名配置。
ADAPTER_ENV_FILES = (Path("/opt/vibi-tts/vibi.env"), Path("/opt/anx/vibi-tts/vibi.env"))

DEFAULTS = {
    "NEW_USERS_10M": "8",
    "NEW_USERS_60M": "25",
    "CALLS_10M": "300",
    "ERRORS_10M": "25",
    "DISK_PERCENT": "85",
    "COOLDOWN_SECONDS": "1800",
    "VOICE_REPEAT_SECONDS": "3600",
    # 滚动窗口整体后移，给重试/异步日志留出结算时间；历史回看有界，非确定终态会标注。
    "REQUEST_SETTLE_SECONDS": "180",
    "REQUEST_HISTORY_SECONDS": "86400",
    # 生图链路：30 分钟窗口。免费站有每日图片额度（429）和按请求预扣（403），
    # 单渠道连续失败是常态级噪音，只有「整条链路零成功」或单渠道全灭才值得叫醒人。
    "IMAGE_ERRORS_30M": "3",
    "IMAGE_CHANNEL_ERRORS_30M": "4",
    # 官方语音额度：按池内可用账号里最好的 max(remaining - reserve) 判断，
    # 低于绝对值或剩余比例都告警；读不到额度另有独立告警，不按 0 处理。
    "CREDITS_REMAINING_MIN": "5000",
    "CREDITS_REMAINING_PERCENT": "15",
}

# /healthz?deep=1 会同步探测上游，适配器自身允许等待 20 秒。监控若只等 5 秒，
# 上游稍慢就会被误报成「适配器不可达」。
HEALTH_TIMEOUT_SECONDS = 25.0

# 适配器把 deep 检查的结果缓存 30 秒，失败结果同样缓存。重试必须跨过这个窗口，
# 否则第二次读到的还是同一次失败。45 秒既盖住 30 秒缓存，也留出上游探测本身的耗时。
ADAPTER_RETRY_SECONDS = 45.0


def env_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        out[key.strip()] = value.strip()
    return out


def log(message: str) -> None:
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"{stamp} {message}"
    print(line)
    LOGFILE.parent.mkdir(parents=True, exist_ok=True)
    with LOGFILE.open("a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def load_state() -> dict:
    try:
        state = json.loads(STATE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        state = {}
    if not isinstance(state, dict):
        state = {}
    if not isinstance(state.get("alerts"), dict):
        state["alerts"] = {}
    state.setdefault("last_summary", "")
    return state


def save_state(state: dict) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=STATE.parent,
                                         prefix=STATE.name + ".", delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(state, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, STATE)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def option(con: sqlite3.Connection, key: str, default: str = "") -> str:
    row = con.execute("select value from options where key=?", (key,)).fetchone()
    return (row[0] if row and row[0] is not None else default)


def service_active(name: str) -> bool:
    result = subprocess.run(
        ["systemctl", "is-active", name], capture_output=True, text=True, timeout=10
    )
    return result.stdout.strip() == "active"


def probe(url: str, timeout: float) -> tuple[bool, int, str]:
    """Return (ok, status, detail); status is 0 when no HTTP response arrived."""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            body = response.read(4096)
        return response.status == 200, response.status, body.decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        # 503 的响应体里带着 upstream_ok / upstream_detail，比 "HTTP Error 503" 有用。
        try:
            body = exc.read(2048).decode("utf-8", "replace")
        except OSError:
            body = ""
        return False, exc.code, body or f"HTTP {exc.code}"
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return False, 0, str(exc)[:200]


def http_ok(url: str, timeout: float = 5.0) -> tuple[bool, str]:
    ok, _, detail = probe(url, timeout)
    return ok, detail


CREDITS_URL = "http://127.0.0.1:8090/v1/official-account"
CREDITS_TIMEOUT_SECONDS = 5.0


def collect_credits() -> dict | None:
    """Read the adapter's read-only official-account report.

    Returns None on any failure and stays silent: adapter unreachability is
    already reported by handle_voice_incident, and that endpoint shares the
    adapter's upstream reads.
    """
    try:
        with urllib.request.urlopen(CREDITS_URL, timeout=CREDITS_TIMEOUT_SECONDS) as response:
            payload = json.loads(response.read(65536).decode("utf-8", "replace"))
    except (urllib.error.URLError, OSError, ValueError):
        return None
    if not isinstance(payload, dict) or not isinstance(payload.get("accounts"), list):
        return None
    return payload


def adapter_allows_unverified_quota() -> bool:
    """Mirror the adapter's ELEVENLABS_ALLOW_UNVERIFIED_QUOTA (off by default)."""
    for path in ADAPTER_ENV_FILES:
        value = env_file(path).get("ELEVENLABS_ALLOW_UNVERIFIED_QUOTA")
        if value is not None:
            return value.strip().lower() in ("1", "true", "yes", "on")
    return False


def deep_probe(url: str) -> tuple[bool, int, str]:
    """Require authenticated upstream health, retrying once before alerting."""
    for attempt in range(2):
        ok, status, detail = probe(url, HEALTH_TIMEOUT_SECONDS)
        try:
            health = json.loads(detail)
            ok = ok and isinstance(health, dict) and health.get("upstream_ok") is True
        except (ValueError, TypeError):
            ok = False
        if ok:
            if attempt:
                log("deep check retry ok")
            return True, status, detail
        # 不把未经信任的上游响应/鉴权详情写入监控日志或邮件。
        log(f"deep check failed ({status or 'no response'}), attempt {attempt+1}/2")
        if not attempt:
            time.sleep(ADAPTER_RETRY_SECONDS)
    return False, status, detail


def request_failure(row: dict) -> str:
    other = row["other"]
    code = other.get("error_code")
    if code == "speech_input_invalid":
        return "input"
    if code in ("upstream_auth_failed", "speech_upstream_failed"):
        return "upstream"
    if code in ("speech_result_unknown", "speech_submit_unknown"):
        return "unknown"
    # 仅兼容已确认的旧音色错误；站内工作台用 /pg 路径。不能仅凭 HTTP 400 分类。
    content = row["content"] or ""
    if (other.get("request_path") in ("/pg/audio/speech", "/v1/audio/speech")
            and content.startswith("status_code=400, ")
            and any(fragment in content for fragment in LEGACY_VOICE_INPUT_ERRORS)):
        return "input"
    try:
        status = int(other.get("status_code") or 0)
    except (TypeError, ValueError):
        status = 0
    if row["channel_id"] and (status in (401, 403, 408, 429) or 500 <= status <= 599):
        return "upstream"
    return "unknown"


LEGACY_VOICE_INPUT_ERRORS = (
    "在这个账号用不了：找不到这个音色。",
    "这个编号在 ElevenLabs 官方音色库里也找不到：",
)


def collect_requests(con: sqlite3.Connection, now: int, settle: int, history: int) -> dict:
    end = now - settle
    start = end - 3600
    columns = 'id,request_id,created_at,type,channel_id,"group",content,other'
    # created_at 和 request_id 均有现成索引；不扫描整个日志表，也不修改表结构。
    rows = con.execute(
        f"select {columns} from logs where created_at>=? and created_at<=? and type in (2,5)",
        (start, now),
    ).fetchall()
    request_ids = sorted({row[1] for row in rows if row[1]})
    by_id = {row[0]: row for row in rows}
    for offset in range(0, len(request_ids), 400):
        batch = request_ids[offset:offset+400]
        marks = ",".join("?" for _ in batch)
        for row in con.execute(
            f"select {columns} from logs where request_id in ({marks})"
            " and created_at>=? and created_at<=? and type in (2,5)",
            (*batch, start-history, now),
        ):
            by_id[row[0]] = row
    traces: dict[tuple, list] = {}
    for raw in by_id.values():
        row = dict(zip(("id", "request_id", "created_at", "type", "channel_id", "group", "content", "other"), raw))
        try:
            other = json.loads(row["other"] or "{}")
        except (ValueError, TypeError):
            other = {}
        row["other"] = other if isinstance(other, dict) else {}
        key = ("request", row["request_id"]) if row["request_id"] else ("log", row["id"])
        traces.setdefault(key, []).append(row)
    windows = {}
    for name, seconds in (("10m", 600), ("60m", 3600)):
        counts = dict.fromkeys(("total", "success", "failed", "input", "upstream", "unknown",
                               "pending", "approximate", "attempt_errors", "attempt_upstream"), 0)
        groups = {}
        attempts = {}
        for trace in traces.values():
            trace.sort(key=lambda row: (row["created_at"], row["id"]))
            if trace[-1]["created_at"] > end:
                counts["pending"] += 1
                continue
            successes = [row for row in trace if row["type"] == 2]
            final = successes[-1] if successes else trace[-1]
            if not end-seconds <= final["created_at"] <= end:
                continue
            outcome = "success" if successes else request_failure(final)
            admin = final["other"].get("admin_info")
            events = admin.get("request_policy") if isinstance(admin, dict) else None
            last_event = events[-1] if isinstance(events, list) and events else None
            decision = last_event.get("decision") if isinstance(last_event, dict) else None
            terminal = isinstance(decision, dict) and decision.get("action") == "stop"
            approximate = not successes and not terminal
            group_key = (final["channel_id"] or 0, final["group"] or "(空)")
            group = groups.setdefault(group_key, {
                "channel_id": group_key[0], "group": group_key[1],
                **dict.fromkeys(("total", "success", "failed", "input", "upstream", "unknown", "approximate"), 0),
            })
            for target in (counts, group):
                target["total"] += 1
                target[outcome] += 1
                target["failed"] += int(not successes)
                target["approximate"] += int(approximate)
            for row in trace:
                if row["type"] != 5:
                    continue
                category = request_failure(row)
                attempt_key = (row["channel_id"] or 0, row["group"] or "(空)")
                attempt = attempts.setdefault(attempt_key, {
                    "channel_id": attempt_key[0], "group": attempt_key[1],
                    "input": 0, "upstream": 0, "unknown": 0,
                })
                attempt[category] += 1
                counts["attempt_errors"] += 1
                counts["attempt_upstream"] += int(category == "upstream")
        counts["groups"] = [groups[key] for key in sorted(groups)]
        counts["attempt_groups"] = [attempts[key] for key in sorted(attempts)]
        windows[name] = counts
    return {"requests_10m": windows["10m"], "requests_60m": windows["60m"],
            "request_settle_seconds": settle, "request_history_seconds": history}


def request_summary(metrics: dict, window: str) -> str:
    stats = metrics["requests_" + window]
    rate = stats["failed"] / stats["total"] if stats["total"] else 0
    lines = [
        f"请求口径 {window}: 成功 {stats['success']}，失败 {stats['failed']}/{stats['total']} ({rate:.0%})；"
        f"输入 {stats['input']}，上游 {stats['upstream']}，未分类/结果不明 {stats['unknown']}。",
        f"窗口后移 {metrics['request_settle_seconds']} 秒；待结算 {stats['pending']}；"
        f"缺少最终标记的近似失败 {stats['approximate']}（轨迹额外回看上限 {metrics['request_history_seconds']} 秒）。",
    ]
    for group in stats["groups"]:
        lines.append(f"{group['group']} / 渠道 #{group['channel_id']}: 成功 {group['success']}，"
                     f"输入 {group['input']}，上游 {group['upstream']}，未分类/结果不明 {group['unknown']}")
    lines.append(f"尝试诊断（非用户失败次数）: 错误 {stats['attempt_errors']}，其中上游 {stats['attempt_upstream']}。")
    for group in stats["attempt_groups"]:
        lines.append(f"尝试 {group['group']} / 渠道 #{group['channel_id']}: 输入 {group['input']}，"
                     f"上游 {group['upstream']}，未分类/结果不明 {group['unknown']}")
    return "\n".join(lines)


def collect(con: sqlite3.Connection, thresholds: dict | None = None) -> dict:
    now = int(time.time())
    settings = thresholds or DEFAULTS
    requests = collect_requests(con, now, max(0, int(settings["REQUEST_SETTLE_SECONDS"])),
                                max(3600, int(settings["REQUEST_HISTORY_SECONDS"])))
    since_10m = now - 600
    since_30m = now - 1800
    since_60m = now - 3600
    since_24h = now - 86400

    new_10m = con.execute(
        "select count(*) from users where created_at>=?", (since_10m,)
    ).fetchone()[0]
    new_60m = con.execute(
        "select count(*) from users where created_at>=?", (since_60m,)
    ).fetchone()[0]
    new_24h = con.execute(
        "select count(*) from users where created_at>=?", (since_24h,)
    ).fetchone()[0]
    total_users = con.execute("select count(*) from users").fetchone()[0]

    # 配额继续按原始成功日志求和，不使用请求去重/后移窗口改变计费汇总口径。
    quota_10m = con.execute(
        "select sum(case when type=2 then quota else 0 end) from logs where created_at>=?",
        (since_10m,),
    ).fetchone()[0]
    quota_60m = con.execute(
        "select sum(case when type=2 then quota else 0 end) from logs where created_at>=?",
        (since_60m,),
    ).fetchone()[0]
    active_users_10m = con.execute(
        "select count(distinct user_id) from logs where type=2 and created_at>=?",
        (since_10m,),
    ).fetchone()[0]
    active_users_60m = con.execute(
        "select count(distinct user_id) from logs where type=2 and created_at>=?",
        (since_60m,),
    ).fetchone()[0]
    models_60m = con.execute(
        "select model_name, count(*) from logs where type=2 and created_at>=?"
        " group by model_name order by 2 desc limit 5",
        (since_60m,),
    ).fetchall()

    # 生图按渠道统计：type=2 成功、type=5 失败。channel_id 为空的是客户端侧错误
    # （鉴权、参数），单独归到「客户端」，不算渠道故障。
    img_rows = con.execute(
        "select l.channel_id, coalesce(c.name, ''),"
        " sum(case when l.type=2 then 1 else 0 end),"
        " sum(case when l.type=5 then 1 else 0 end)"
        " from logs l left join channels c on c.id=l.channel_id"
        " where l.created_at>=? and l.model_name like 'gpt-image%'"
        " group by l.channel_id",
        (since_30m,),
    ).fetchall()
    img_channels = [
        {
            "id": cid,
            "name": name or (f"#{cid}" if cid else "客户端"),
            "ok": ok or 0,
            "err": err or 0,
        }
        for cid, name, ok, err in img_rows
    ]
    img_ok_30m = sum(item["ok"] for item in img_channels)
    img_err_30m = sum(item["err"] for item in img_channels)

    disk = shutil.disk_usage("/")
    disk_percent = round(disk.used / disk.total * 100, 1)

    services = {
        name: service_active(name)
        for name in ("new-api", "vibi-tts", "vibi-eleven", "nginx")
    }
    adapter_ok, adapter_status, adapter_detail = deep_probe(
        "http://127.0.0.1:8090/healthz?deep=1"
    )
    facade_ok, facade_detail = http_ok("http://127.0.0.1:8091/healthz")
    upstream_ok = None
    try:
        health = json.loads(adapter_detail)
        if isinstance(health, dict) and isinstance(health.get("upstream_ok"), bool):
            upstream_ok = health["upstream_ok"]
    except (ValueError, TypeError):
        pass

    # 用户分组必须能在 GroupRatio 里查到倍率，或至少被某个启用渠道提供；
    # 两者都没有时，账号存在但任何请求都找不到可用渠道。
    ratio_raw = option(con, "GroupRatio") or option(con, "group_ratio_setting.group_ratio")
    try:
        priced_groups = set(json.loads(ratio_raw)) if ratio_raw else set()
    except (TypeError, ValueError):
        priced_groups = set()
    routable_groups = {
        row[0]
        for row in con.execute(
            'select distinct "group" from abilities where enabled=1'
        ).fetchall()
        if row[0]
    }
    invalid_groups = []
    if priced_groups:
        for group, count in con.execute(
            'select "group", count(*) from users group by "group"'
        ).fetchall():
            name = (group or "").strip()
            if name not in priced_groups and name not in routable_groups:
                invalid_groups.append({"group": name or "(空)", "users": count})
    configured_default = option(con, "general_setting.default_user_group")
    # 注册兜底只认 GroupRatio；只有渠道、没有倍率的分组不算有效默认值。
    default_group_ok = not configured_default or configured_default in priced_groups

    return {
        "now": now,
        "new_10m": new_10m or 0,
        "new_60m": new_60m or 0,
        "new_24h": new_24h or 0,
        "total_users": total_users,
        **requests,
        "calls_10m": requests["requests_10m"]["success"],
        "calls_60m": requests["requests_60m"]["success"],
        "err_10m": requests["requests_10m"]["failed"],
        "err_60m": requests["requests_60m"]["failed"],
        "quota_10m": quota_10m or 0,
        "quota_60m": quota_60m or 0,
        "active_users_10m": active_users_10m or 0,
        "active_users_60m": active_users_60m or 0,
        "models_60m": models_60m,
        "img_ok_30m": img_ok_30m,
        "img_err_30m": img_err_30m,
        "img_channels": img_channels,
        "disk_percent": disk_percent,
        "services": services,
        "adapter_ok": adapter_ok,
        "adapter_status": adapter_status,
        "upstream_ok": upstream_ok,
        "adapter_detail": adapter_detail,
        "facade_ok": facade_ok,
        "invalid_groups": invalid_groups,
        "configured_default": configured_default,
        "default_group_ok": default_group_ok,
    }


def evaluate(metrics: dict, thresholds: dict) -> list[dict]:
    alerts: list[dict] = []
    down = [name for name, ok in metrics["services"].items() if not ok]
    if down:
        alerts.append(
            {
                "key": "services-down",
                "cooldown": 300,
                "subject": "服务不可用: " + ", ".join(down),
                "body": "以下 systemd 服务未运行: " + ", ".join(down),
            }
        )
    # Vibi deep 健康由 handle_voice_incident 独立维护事故/恢复生命周期。
    if not metrics["facade_ok"]:
        alerts.append(
            {
                "key": "facade-down",
                "cooldown": 300,
                "subject": "ElevenLabs 兼容层不可达",
                "body": "http://127.0.0.1:8091/healthz 不可达",
            }
        )
    if metrics["new_10m"] >= thresholds["NEW_USERS_10M"]:
        alerts.append(
            {
                "key": "signup-surge",
                "cooldown": int(thresholds["COOLDOWN_SECONDS"]),
                "subject": f"注册激增: 10 分钟 {metrics['new_10m']} 人",
                "body": (
                    f"最近 10 分钟新增 {metrics['new_10m']} 个用户，"
                    f"最近 1 小时 {metrics['new_60m']} 个。请确认是否正常推广流量。"
                ),
            }
        )
    if metrics["new_60m"] >= thresholds["NEW_USERS_60M"]:
        alerts.append(
            {
                "key": "signup-surge-hour",
                "cooldown": 3600,
                "subject": f"注册激增: 1 小时 {metrics['new_60m']} 人",
                "body": f"最近 1 小时新增 {metrics['new_60m']} 个用户，请关注额度消耗。",
            }
        )
    if metrics["calls_10m"] >= thresholds["CALLS_10M"]:
        alerts.append(
            {
                "key": "calls-surge",
                "cooldown": int(thresholds["COOLDOWN_SECONDS"]),
                "subject": f"调用量升高: 10 分钟 {metrics['calls_10m']} 次",
                "body": (
                    f"最近 10 分钟语音调用 {metrics['calls_10m']} 次，"
                    f"活跃用户 {metrics['active_users_10m']}，请留意上游余额和并发。"
                ),
            }
        )
    for group in metrics["requests_10m"]["groups"]:
        for category, key, label in (("upstream", "upstream-errors", "上游失败"),
                                     ("unknown", "error-rate", "未分类/结果不明失败"),
                                     ("input", "input-errors", "输入/音色问题（非上游故障）")):
            count = group[category]
            rate = count / group["total"]
            if count < thresholds["ERRORS_10M"] and not (group["total"] >= 20 and rate >= .2):
                continue
            alerts.append({
                "key": f"{key}:{group['channel_id']}:{group['group']}",
                "cooldown": int(thresholds["COOLDOWN_SECONDS"]),
                "subject": f"{group['group']} / #{group['channel_id']} {label}: 10 分钟 {count} 个请求",
                "body": f"{label} {count}/{group['total']} ({rate:.0%})；按最终渠道/分组统计。\n"
                        + request_summary(metrics, "10m"),
            })
    # 生图链路：整条零成功才算事故；还能出图时只报「某个渠道全灭」。
    img_attempts = metrics["img_ok_30m"] + metrics["img_err_30m"]
    if metrics["img_err_30m"] >= thresholds["IMAGE_ERRORS_30M"]:
        detail = "\n".join(
            f"#{item['id']} {item['name']}: 成功 {item['ok']}，失败 {item['err']}"
            for item in metrics["img_channels"]
        )
        failing = [
            item
            for item in metrics["img_channels"]
            if item["id"]
            and item["err"] >= thresholds["IMAGE_CHANNEL_ERRORS_30M"]
            and not item["ok"]
        ]
        if not metrics["img_ok_30m"]:
            alerts.append(
                {
                    "key": "image-chain-down",
                    "cooldown": int(thresholds["COOLDOWN_SECONDS"]),
                    "subject": (
                        f"生图链路 30 分钟零成功（失败 {metrics['img_err_30m']} 次）"
                    ),
                    "body": (
                        "最近 30 分钟所有生图请求都失败了，免费→kexi→mze 三档兜底"
                        "都没能出图，客户会直接看到报错:\n" + detail
                    ),
                }
            )
        elif failing:
            ids = ",".join(str(item["id"]) for item in failing)
            names = "、".join(f"#{item['id']} {item['name']}" for item in failing)
            alerts.append(
                {
                    "key": f"image-channel:{ids}",
                    "cooldown": int(thresholds["COOLDOWN_SECONDS"]),
                    "subject": f"生图渠道全灭: {names}",
                    "body": (
                        "以下渠道最近 30 分钟一次都没成功，请求已被兜底到下一档，"
                        "但兜底链正在变薄:\n" + detail
                    ),
                }
            )
        elif img_attempts >= 8 and metrics["img_err_30m"] / img_attempts >= 0.6:
            alerts.append(
                {
                    "key": "image-error-rate",
                    "cooldown": int(thresholds["COOLDOWN_SECONDS"]),
                    "subject": (
                        f"生图错误率异常: 30 分钟失败 {metrics['img_err_30m']} 次"
                    ),
                    "body": (
                        f"最近 30 分钟生图成功 {metrics['img_ok_30m']} 次、"
                        f"失败 {metrics['img_err_30m']} 次，错误率 "
                        f"{metrics['img_err_30m'] / img_attempts:.0%}。\n" + detail
                    ),
                }
            )
    if not metrics["default_group_ok"]:
        alerts.append(
            {
                "key": "invalid-default-group",
                "cooldown": 3600,
                "subject": "默认用户分组无效",
                "body": (
                    f"general_setting.default_user_group = {metrics['configured_default']!r}，"
                    "不在 GroupRatio 中。新用户会被注册兜底放到可用分组，"
                    "但请把该设置改成 default。"
                ),
            }
        )
    if metrics["invalid_groups"]:
        groups = ", ".join(
            f"{item['group']}×{item['users']}" for item in metrics["invalid_groups"]
        )
        alerts.append(
            {
                "key": "invalid-user-groups",
                "cooldown": 3600,
                "subject": "用户停在无效分组",
                "body": (
                    "以下分组的用户既没有分组倍率，也没有启用的渠道，"
                    "调用会找不到可用渠道:\n"
                    + groups
                    + "\n\n把用户改回 default，或为该分组补齐倍率与渠道。"
                ),
            }
        )
    if metrics["disk_percent"] >= thresholds["DISK_PERCENT"]:
        alerts.append(
            {
                "key": "disk",
                "cooldown": 21600,
                "subject": f"磁盘使用率 {metrics['disk_percent']}%",
                "body": "根分区剩余空间不足，请检查日志和缓存目录。",
            }
        )
    # 官方语音额度：与 official_credit_check 同口径，取池内最好的可用账号；
    # limit<=0 或读不到的账号既不算 0%，也不参与最佳值，避免误报。
    credits = metrics.get("credits")
    if isinstance(credits, dict):
        accounts = [item for item in (credits.get("accounts") or []) if isinstance(item, dict)]
        try:
            reserve = max(0, int(credits.get("reserve") or 0))
        except (TypeError, ValueError):
            reserve = 0
        best = None
        readable = 0
        for account in accounts:
            used = account.get("used")
            limit = account.get("limit")
            if used is None or limit is None:
                continue
            readable += 1
            remaining = account.get("remaining")
            if account.get("available") is False or account.get("resting") or remaining is None:
                continue
            try:
                limit, used, remaining = int(limit), int(used), int(remaining)
            except (TypeError, ValueError):
                continue
            if limit <= 0:
                continue
            headroom = remaining - reserve
            if best is None or headroom > best[0]:
                best = (headroom, account.get("key_id") or "?", remaining, limit, used)
        if best is not None:
            headroom, key_id, remaining, limit, used = best
            percent = (limit - used) / limit * 100
            if (headroom < thresholds["CREDITS_REMAINING_MIN"]
                    or percent < thresholds["CREDITS_REMAINING_PERCENT"]):
                alerts.append(
                    {
                        "key": "credits-low",
                        "cooldown": 21600,
                        "subject": "官方语音额度不足",
                        "body": (
                            f"可用账号中额度最高的 {key_id} 剩余 {remaining}/{limit}"
                            f" ({percent:.0f}%)，扣掉安全预留 {reserve} 后只剩 {headroom}。\n"
                            f"阈值: 可用额度 < {thresholds['CREDITS_REMAINING_MIN']:.0f}"
                            f" 或剩余比例 < {thresholds['CREDITS_REMAINING_PERCENT']:.0f}%。\n"
                            "额度见底后官方合成会返回 429（speech_upstream_failed）；"
                            "请到 ElevenLabs 后台充值，或把流量切到语音-第三方。"
                        ),
                    }
                )
        elif accounts and not readable and any(not item.get("resting") for item in accounts):
            # 全是休息中的账号属于正常休息，不算读取失败。
            if adapter_allows_unverified_quota():
                outcome = (
                    "适配器打开了 ELEVENLABS_ALLOW_UNVERIFIED_QUOTA，调用仍会继续，"
                    "由上游在真实余额耗尽时自行拒绝（402/429）。"
                )
            else:
                outcome = (
                    "适配器未允许未验证额度，调用会 fail-closed：官方合成直接返回 "
                    "429（speech_upstream_failed），直到至少一个账号恢复可读。"
                )
            alerts.append(
                {
                    "key": "credits-unreadable",
                    "cooldown": 1800,
                    "subject": "官方语音额度读取失败",
                    "body": (
                        "账号池里没有任何一个账号能读到已用/总量，无法判断还剩多少额度。\n"
                        + outcome
                    ),
                }
            )
    return alerts


def handle_voice_incident(con: sqlite3.Connection, state: dict, metrics: dict,
                          thresholds: dict, dry: bool = False) -> int:
    if dry:
        state = copy.deepcopy(state)
    now = metrics["now"]
    incident = state.get("voice_incident")
    if not isinstance(incident, dict):
        legacy = state.get("alerts", {})
        last = max((value for key, value in legacy.items()
                    if key in ("upstream-down", "adapter-down") and isinstance(value, (int, float))
                    and 0 <= now-value <= 3600), default=0)
        incident = {"active": bool(last), "first_seen": last, "last_sent": last, "success_streak": 0}
        state["voice_incident"] = incident
    healthy = metrics["adapter_ok"] is True and metrics["upstream_ok"] is True
    if healthy:
        if not incident.get("active"):
            return 0
        # 相隔至少四分钟，防止跨 timer 时间槽的相邻人工运行被误当两轮恢复。
        previous = incident.get("last_success_at")
        if previous is not None and now-previous < 240:
            return 0
        if previous is None:
            incident["success_streak"] = 0
        incident["last_success_at"] = now
        incident["success_streak"] = incident.get("success_streak", 0) + 1
        if incident["success_streak"] < 2:
            return 0
        subject = "官方语音链路已恢复"
        body = "官方语音账号探测连续两个 timer 轮次成功；这不代表已验证收费语音生成。"
    else:
        incident["success_streak"] = 0
        incident.pop("last_success_run", None)
        incident.pop("last_success_at", None)
        if not incident.get("active"):
            incident.update(active=True, first_seen=now, last_sent=0)
        last = incident.get("last_sent", 0)
        if last and now-last < thresholds["VOICE_REPEAT_SECONDS"]:
            return 0
        subject = "官方语音链路异常" + ("（持续）" if last else "")
        status = metrics["adapter_status"]
        detail = ""
        try:
            health = json.loads(metrics.get("adapter_detail") or "{}")
            if isinstance(health, dict) and isinstance(health.get("upstream_detail"), str):
                detail = health["upstream_detail"][:2000].lower()
        except (ValueError, TypeError):
            raw_detail = metrics.get("adapter_detail")
            if not status and isinstance(raw_detail, str):
                detail = raw_detail[:2000].lower()
        upstream = "unknown"
        match = re.search(r"\b(?:http(?: error)?|status(?:_code)?)\s*[:=]?\s*([1-5][0-9]{2})\b", detail)
        if match:
            upstream = "HTTP " + match[1]
        elif "timeout" in detail or "timed out" in detail:
            upstream = "timeout"
        elif any(word in detail for word in ("connection", "transport", "urlerror", "ssl", "tls", "dns", "network")):
            upstream = "transport"
        body = ("官方语音链路 deep 检查经双探测未确认可用。"
                f"适配器 HTTP 状态: {status or '无响应'}；上游探测分类: {upstream}。\n"
                "探测的是用户实际付费走的官方账号读取，没有进行收费生成。")
    body += f"\n本次事故首次发现: {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(incident['first_seen']))}"
    if dry:
        print("ALERT voice-incident", subject)
        return 0
    if not send_mail(con, subject, body + "\n\n" + summary_body(metrics)):
        return 0
    incident["last_sent"] = now
    if healthy:
        incident.update(active=False, recovered_at=now, success_streak=0)
    return 1


# --- Orbitix 免费档恢复探测 -------------------------------------------------
# 2026-11-13：new.orbitix.site 宕机后手动停用了 61/62。这里每轮（5 分钟）探测
# 一次上游，连续两次 200 才自动重新启用并邮件通知，避免免费档被永久遗忘。
# 只接管 state 里记录在 manages 的渠道；管理员手动启用后自动交还控制权。
ORBITIX_PROBE_KEY = "orbitix_probe"
ORBITIX_PROBE_TIMEOUT = 12.0
ORBITIX_RECOVER_STREAK = 2


def admin_access_token(con: sqlite3.Connection) -> str:
    row = con.execute("select access_token from users where id=1").fetchone()
    return row[0] if row and row[0] else ""


def probe_image_models(base_url: str, key: str) -> tuple[bool, str]:
    url = base_url.rstrip("/") + "/v1/models"
    request = urllib.request.Request(url, headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(request, timeout=ORBITIX_PROBE_TIMEOUT) as response:
            body = response.read(65536).decode("utf-8", "replace")
        models = json.loads(body).get("data") or []
        ids = [str(item.get("id", "")) for item in models if isinstance(item, dict)]
        images = [item for item in ids if "image" in item]
        if response.status == 200 and images:
            return True, "HTTP 200, image models: " + ", ".join(images[:4])
        return False, "HTTP %s, %d image models" % (response.status, len(images))
    except urllib.error.HTTPError as exc:
        return False, "HTTP %s" % exc.code
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return False, str(exc)[:160]


def admin_api(method: str, path_str: str, token: str, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        "http://127.0.0.1:3000" + path_str,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "New-Api-User": "1",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read())


def handle_orbitix(con: sqlite3.Connection, state: dict, dry: bool = False, test: bool = False) -> None:
    probe_state = state.setdefault(ORBITIX_PROBE_KEY, {})
    managed = [int(item) for item in (probe_state.get("manages") or [])]
    if not managed or test:
        return
    marks = ",".join("?" for _ in managed)
    rows = con.execute(
        "select id,status,base_url,key from channels where id in (%s)" % marks, managed
    ).fetchall()
    if not rows:
        probe_state["manages"] = []
        return
    if all(row[1] == 1 for row in rows):
        probe_state["manages"] = []
        probe_state["released_at"] = int(time.time())
        log("orbitix probe: channels re-enabled manually, automation released")
        return
    target = next((row for row in rows if row[1] == 1), rows[0])
    base_url = (target[2] or "").strip()
    raw_key = (target[3] or "").strip()
    if raw_key.startswith("["):
        try:
            parsed = json.loads(raw_key)
            key = str(parsed[0]).strip() if parsed else ""
        except ValueError:
            key = ""
    else:
        key = raw_key.splitlines()[0].strip() if raw_key else ""
    if not base_url or not key:
        log("orbitix probe skipped: channel has no base_url or key")
        return
    ok, detail = probe_image_models(base_url, key)
    now = int(time.time())
    probe_state["last_probe"] = now
    probe_state["last_detail"] = detail
    if ok:
        probe_state["ok_streak"] = int(probe_state.get("ok_streak") or 0) + 1
        probe_state["fail_streak"] = 0
    else:
        probe_state["ok_streak"] = 0
        probe_state["fail_streak"] = int(probe_state.get("fail_streak") or 0) + 1
    if dry:
        print(
            "ORBITIX probe ok=%s detail=%s ok_streak=%s fail_streak=%s"
            % (ok, detail, probe_state["ok_streak"], probe_state["fail_streak"])
        )
        return
    log(
        "orbitix probe: ok=%s streak=%s/%s detail=%s"
        % (ok, probe_state["ok_streak"], ORBITIX_RECOVER_STREAK, detail)
    )
    if not ok or probe_state["ok_streak"] < ORBITIX_RECOVER_STREAK:
        return
    disabled = [row[0] for row in rows if row[1] != 1]
    token = admin_access_token(con)
    if not token:
        log("orbitix recovery skipped: admin access token missing")
        return
    try:
        result = admin_api(
            "POST", "/api/channel/status/batch", token, {"ids": disabled, "status": 1}
        )
    except Exception as exc:  # 探测任务不能因单次 API 失败退出
        log("orbitix recovery failed: %s: %s" % (type(exc).__name__, exc))
        return
    if not result.get("success"):
        log("orbitix recovery rejected: %s" % json.dumps(result, ensure_ascii=False)[:200])
        return
    downtime = (now - int(probe_state.get("disabled_at") or now)) / 3600
    probe_state["manages"] = []
    probe_state["recovered_at"] = now
    log("orbitix recovered: enabled channels %s after %.1fh" % (disabled, downtime))
    body = chr(10).join(
        [
            "探测 %s/v1/models 连续 %d 次成功（%s）。"
            % (base_url, ORBITIX_RECOVER_STREAK, detail),
            "已自动重新启用渠道 %s，生图链路恢复免费档：Orbitix(10) -> kexi(5) -> mze(0)。"
            % ", ".join(str(item) for item in disabled),
            "停用时长约 %.1f 小时。" % downtime,
        ]
    )
    send_mail(
        con,
        "Orbitix 已恢复，%s 已自动启用"
        % ",".join(str(item) for item in disabled),
        body,
    )


VIBI_REENABLE_KEY = "vibi_reenable"
VIBI_REENABLE_CHANNEL = 71
VIBI_REENABLE_STREAK = 2
VIBI_REENABLE_TIMEOUT = 20.0
VIBI_REENABLE_ENABLED = False


def vibi_probe(timeout: float = VIBI_REENABLE_TIMEOUT) -> tuple[bool, str]:
    """Ask the adapter's own third-party probe; read-only, never generates."""
    url = "http://127.0.0.1:8090/healthz?deep=vibi"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            body = response.read(65536).decode("utf-8", "replace")
        data = json.loads(body)
        return (
            isinstance(data, dict) and data.get("upstream_ok") is True,
            str((data or {}).get("upstream_detail") or "")[:160],
        )
    except urllib.error.HTTPError as exc:
        # A 503 carries the same JSON verdict as the 200 case.
        try:
            data = json.loads(exc.read(65536).decode("utf-8", "replace"))
            detail = str((data or {}).get("upstream_detail") or "HTTP %s" % exc.code)
            return False, detail[:160]
        except (ValueError, OSError):
            return False, "HTTP %s" % exc.code
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return False, str(exc)[:160]


def handle_vibi_reenable(con: sqlite3.Connection, state: dict, dry: bool = False) -> int:
    """Tell the owner when the disabled third-party group answers again.

    Channel 71 is switched off while the Vibi upstream is down. It is not
    re-enabled from here: that path can bill, so recovery is reported and the
    owner decides. Two healthy timer rounds in a row are required, and the
    reminder is sent once per outage.
    """
    entry = state.get(VIBI_REENABLE_KEY)
    if not isinstance(entry, dict):
        entry = {}
    entry.setdefault("ok_streak", 0)
    entry.setdefault("notified", False)
    state[VIBI_REENABLE_KEY] = entry
    row = con.execute(
        "select status from channels where id=?", (VIBI_REENABLE_CHANNEL,)
    ).fetchone()
    if not row:
        return 0
    if row[0] != 2:
        # Enabled again (by hand or by another tool): watch from scratch.
        entry.update(ok_streak=0, notified=False)
        return 0
    if entry.get("notified"):
        return 0
    ok, detail = vibi_probe()
    if not ok:
        entry["ok_streak"] = 0
        entry["last_detail"] = detail
        return 0
    entry["ok_streak"] = int(entry.get("ok_streak") or 0) + 1
    if entry["ok_streak"] < VIBI_REENABLE_STREAK:
        return 0
    subject = "第三方语音渠道已恢复，可重新启用 71 号"
    body = (
        "Vibi 第三方探测连续 %d 个 timer 轮次返回可用，71 号「语音-第三方」仍是停用状态。\n"
        "它不会自动启用：确认后到后台「渠道」里启用 71 号即可，\n"
        "或调用 /api/channel/status/batch 传 {\"ids\":[71],\"status\":1}。\n"
        "没有进行收费生成探测。" % VIBI_REENABLE_STREAK
    )
    if dry:
        print("ALERT vibi-recovered", subject)
        return 0
    if not send_mail(con, subject, body):
        return 0
    entry["notified"] = True
    return 1


# --- 客服工单提醒 -----------------------------------------------------------
# 用户只有在客服里点「转人工」才会写 assistant_support_tickets，所以这张表里
# 每一条没处理的行都代表「有人在等我回」。每轮 timer（5 分钟）检查一次：
# 新工单立刻发信；同一张工单一直没处理，每 6 小时再补一封，避免第一封被淹没。
SUPPORT_TICKET_KEY = "support_tickets"
SUPPORT_TICKET_REPEAT_SECONDS = 6 * 3600
SUPPORT_TICKET_PREVIEW_RUNES = 400
SUPPORT_TICKET_SEEN_LIMIT = 500


def handle_support_tickets(con: sqlite3.Connection, state: dict, dry: bool = False) -> int:
    entry = state.get(SUPPORT_TICKET_KEY)
    if not isinstance(entry, dict):
        entry = {}
    seen = entry.get("seen")
    if not isinstance(seen, list):
        seen = []
    reminders = entry.get("last_reminder")
    if not isinstance(reminders, dict):
        reminders = {}
    entry["seen"] = seen
    entry["last_reminder"] = reminders
    state[SUPPORT_TICKET_KEY] = entry

    try:
        rows = con.execute(
            "select id, user_id, created_at, question from assistant_support_tickets"
            " where status != 'resolved' order by created_at"
        ).fetchall()
    except sqlite3.Error as exc:
        log(f"support ticket query failed: {type(exc).__name__}")
        return 0

    now = int(time.time())
    open_ids = set()
    due = []
    for ticket_id, user_id, created_at, question in rows:
        open_ids.add(ticket_id)
        first = ticket_id not in seen
        last = reminders.get(ticket_id)
        if not first and isinstance(last, (int, float)) and now - last < SUPPORT_TICKET_REPEAT_SECONDS:
            continue
        due.append((ticket_id, user_id, created_at or 0, question or "", first))

    # 已经处理掉的工单不再占状态位，避免 state.json 越积越大。
    entry["seen"] = [item for item in seen if item in open_ids][-SUPPORT_TICKET_SEEN_LIMIT:]
    entry["last_reminder"] = {k: v for k, v in reminders.items() if k in open_ids}
    if not due:
        return 0

    new_count = sum(1 for item in due if item[4])
    subject = (
        f"客服有 {new_count} 张新工单" if new_count == len(due)
        else f"客服还有 {len(due)} 张工单没处理"
    )
    lines = [f"现在共有 {len(rows)} 张未处理工单，其中 {new_count} 张是新的。", ""]
    for ticket_id, user_id, created_at, question, first in due:
        stamp = time.strftime("%m-%d %H:%M", time.localtime(created_at)) if created_at else "时间未知"
        text = " ".join(question.split())
        if len(text) > SUPPORT_TICKET_PREVIEW_RUNES:
            text = text[:SUPPORT_TICKET_PREVIEW_RUNES] + "…"
        lines.append(f"[{'新' if first else '仍未处理'}] {stamp} 用户 #{user_id}")
        lines.append(f"  {text}")
        lines.append("")
    lines.append("回复地址：https://anxforever.shop/support-inbox")
    body = "\n".join(lines)

    if dry:
        print("ALERT support-tickets", subject, "due=%d" % len(due))
        return 0
    if not send_mail(con, subject, body):
        return 0
    for ticket_id, _uid, _ts, _q, _first in due:
        if ticket_id not in entry["seen"]:
            entry["seen"].append(ticket_id)
        entry["last_reminder"][ticket_id] = now
    entry["seen"] = entry["seen"][-SUPPORT_TICKET_SEEN_LIMIT:]
    return 1


def send_mail(con: sqlite3.Connection, subject: str, body: str) -> bool:
    host = option(con, "SMTPServer")
    port = int(option(con, "SMTPPort", "465") or 465)
    user = option(con, "SMTPAccount")
    sender = option(con, "SMTPFrom", user)
    password = option(con, "SMTPToken")
    if not (host and user and password):
        log("mail skipped: SMTP is not configured")
        return False

    cfg = env_file(ENV_FILE)
    storefront = env_file(STOREFRONT_ENV)
    recipient = (
        cfg.get("ALERT_EMAIL")
        or os.environ.get("ALERT_EMAIL")
        or storefront.get("ADMIN_EMAIL")
        or user
    )
    recipients = [item.strip() for item in recipient.split(",") if item.strip()]
    if not recipients:
        log("mail skipped: ALERT_EMAIL is empty")
        return False

    message = EmailMessage()
    message["From"] = sender
    message["To"] = ", ".join(recipients)
    message["Subject"] = "[Anx 监控] " + subject
    message.set_content(body + "\n\n— anx-monitor")
    context = ssl.create_default_context()
    try:
        if option(con, "SMTPSSLEnabled", "true") == "true":
            with smtplib.SMTP_SSL(host, port, context=context, timeout=20) as client:
                client.login(user, password)
                client.send_message(message)
        else:
            with smtplib.SMTP(host, port, timeout=20) as client:
                client.starttls(context=context)
                client.login(user, password)
                client.send_message(message)
    except (smtplib.SMTPException, OSError) as exc:
        log(f"mail failed: {type(exc).__name__}")
        return False
    log(f"mail sent: {subject}")
    return True


def summary_body(metrics: dict) -> str:
    quota_cny = metrics["quota_60m"] / 500000 * 7.3
    models = ", ".join(f"{name}×{count}" for name, count in metrics["models_60m"]) or "无"
    invalid = (
        ", ".join(
            f"{item['group']}×{item['users']}" for item in metrics["invalid_groups"]
        )
        or "无"
    )
    default_group = metrics["configured_default"] or "default"
    if not metrics["default_group_ok"]:
        default_group += " (无效)"
    credits = metrics.get("credits")
    if not isinstance(credits, dict):
        credit_line = "额度读取失败"
    else:
        parts = []
        for account in credits.get("accounts") or []:
            if not isinstance(account, dict):
                continue
            key_id = str(account.get("key_id") or "?")
            used, limit, remaining = account.get("used"), account.get("limit"), account.get("remaining")
            if account.get("resting"):
                parts.append(f"{key_id} 休息中")
            elif not isinstance(used, int) or not isinstance(limit, int) or limit <= 0 \
                    or not isinstance(remaining, int):
                parts.append(f"{key_id} 额度读取失败")
            else:
                reset = account.get("reset_unix")
                reset_text = (
                    time.strftime("%Y-%m-%d", time.localtime(reset)) + " 重置"
                    if isinstance(reset, int) else "重置日未知"
                )
                parts.append(f"{key_id} 剩余 {remaining}/{limit}"
                             f" ({(limit - used) / limit:.0%})，{reset_text}")
        credit_line = "；".join(parts) or "无账号"
    return (
        f"用户总数: {metrics['total_users']}\n"
        f"近 24 小时新增: {metrics['new_24h']}\n"
        f"{request_summary(metrics, '10m')}\n"
        f"{request_summary(metrics, '60m')}\n"
        f"近 1 小时活跃用户: {metrics['active_users_60m']}\n"
        f"近 1 小时消耗配额: {metrics['quota_60m']} (约 ¥{quota_cny:.2f} 面值)\n"
        f"热门模型: {models}\n"
        f"近 30 分钟生图: 成功 {metrics['img_ok_30m']}，失败 {metrics['img_err_30m']}\n"
        f"默认分组: {default_group}\n"
        f"无效分组: {invalid}\n"
        f"官方语音额度: {credit_line}\n"
        f"磁盘: {metrics['disk_percent']}%"
    )


def main() -> int:
    test = "--test" in sys.argv
    dry = "--dry-run" in sys.argv
    thresholds = {key: float(value) for key, value in DEFAULTS.items()}
    overrides = env_file(ENV_FILE)
    for key in DEFAULTS:
        if key in overrides:
            thresholds[key] = float(overrides[key])

    con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=10)
    metrics = collect(con, thresholds)
    metrics["credits"] = collect_credits()
    alerts = evaluate(metrics, thresholds)
    state = load_state()
    handle_orbitix(con, copy.deepcopy(state) if dry else state, dry=dry, test=test)
    vibi_sent = (
        handle_vibi_reenable(con, copy.deepcopy(state) if dry else state, dry=dry)
        if VIBI_REENABLE_ENABLED
        else 0
    )
    support_sent = handle_support_tickets(
        con, copy.deepcopy(state) if dry else state, dry=dry
    )

    if dry:
        handle_voice_incident(con, state, metrics, thresholds, dry=True)
        for alert in alerts:
            print("ALERT", alert["key"], alert["subject"])
        print(request_summary(metrics, "10m"))
        print(json.dumps({k: metrics[k] for k in ("new_10m", "new_60m", "calls_10m", "err_10m", "active_users_10m", "disk_percent", "img_ok_30m", "img_err_30m", "credits")}, ensure_ascii=False))
        return 0

    if test:
        ok = send_mail(
            con,
            "测试邮件",
            "这是一封测试邮件，收到即表示监控告警通道正常。\n\n" + summary_body(metrics),
        )
        log("test mail ok" if ok else "test mail failed")
        return 0 if ok else 1

    now = metrics["now"]
    sent = handle_voice_incident(con, state, metrics, thresholds) + vibi_sent + support_sent
    for alert in alerts:
        last = state["alerts"].get(alert["key"], 0)
        if now - last < alert["cooldown"]:
            continue
        if send_mail(con, alert["subject"], alert["body"] + "\n\n" + summary_body(metrics)):
            state["alerts"][alert["key"]] = now
            sent += 1

    today = time.strftime("%Y-%m-%d")
    if time.localtime().tm_hour >= 9 and state.get("last_summary") != today:
        if send_mail(con, "每日概览 " + today, summary_body(metrics)):
            state["last_summary"] = today

    state["metrics"] = {
        "at": now,
        "new_10m": metrics["new_10m"],
        "new_60m": metrics["new_60m"],
        "total_users": metrics["total_users"],
        "calls_10m": metrics["calls_10m"],
        "err_10m": metrics["err_10m"],
        "active_users_10m": metrics["active_users_10m"],
        "disk_percent": metrics["disk_percent"],
    }
    save_state(state)
    log(
        "checked "
        f"users+{metrics['new_10m']}/10m calls={metrics['calls_10m']} "
        f"errors={metrics['err_10m']} alerts_sent={sent}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
