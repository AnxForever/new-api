#!/usr/bin/env python3
"""Lightweight monitoring and alerting for the Anx voice site.

Runs from a systemd timer every five minutes. It reads the New API SQLite
database, checks local services and the TTS adapter health, and emails the admin
when something needs attention. Alerts are de-duplicated with cooldowns.
"""

from __future__ import annotations

import json
import os
import shutil
import smtplib
import sqlite3
import ssl
import subprocess
import sys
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

DEFAULTS = {
    "NEW_USERS_10M": "8",
    "NEW_USERS_60M": "25",
    "CALLS_10M": "300",
    "ERRORS_10M": "25",
    "DISK_PERCENT": "85",
    "COOLDOWN_SECONDS": "1800",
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
        return json.loads(STATE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"alerts": {}, "last_summary": ""}


def save_state(state: dict) -> None:
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(state), encoding="utf-8")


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
        return response.status == 200, response.status, body.decode("utf-8", "replace")[:200]
    except urllib.error.HTTPError as exc:
        # 503 的响应体里带着 upstream_ok / upstream_detail，比 "HTTP Error 503" 有用。
        try:
            body = exc.read(2048).decode("utf-8", "replace")
        except OSError:
            body = ""
        return False, exc.code, (body or f"HTTP {exc.code}")[:200]
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return False, 0, str(exc)[:200]


def http_ok(url: str, timeout: float = 5.0) -> tuple[bool, str]:
    ok, _, detail = probe(url, timeout)
    return ok, detail


def deep_probe(url: str) -> tuple[bool, int, str]:
    """Probe the adapter's deep health once, retrying once before alerting."""
    ok, status, detail = probe(url, HEALTH_TIMEOUT_SECONDS)
    if ok:
        return ok, status, detail
    log(
        f"deep check failed ({status or 'no response'}): {detail}; "
        f"retrying once in {ADAPTER_RETRY_SECONDS:.0f}s"
    )
    time.sleep(ADAPTER_RETRY_SECONDS)
    ok, status, detail = probe(url, HEALTH_TIMEOUT_SECONDS)
    if ok:
        log("deep check retry ok")
    else:
        log(f"deep check retry failed ({status or 'no response'}): {detail}")
    return ok, status, detail


def collect(con: sqlite3.Connection) -> dict:
    now = int(time.time())
    since_10m = now - 600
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

    calls_10m, err_10m, quota_10m = con.execute(
        "select sum(case when type=2 then 1 else 0 end),"
        " sum(case when type=5 then 1 else 0 end),"
        " sum(case when type=2 then quota else 0 end)"
        " from logs where created_at>=?",
        (since_10m,),
    ).fetchone()
    calls_60m, err_60m, quota_60m = con.execute(
        "select sum(case when type=2 then 1 else 0 end),"
        " sum(case when type=5 then 1 else 0 end),"
        " sum(case when type=2 then quota else 0 end)"
        " from logs where created_at>=?",
        (since_60m,),
    ).fetchone()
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
    upstream_ok = False
    try:
        upstream_ok = bool(json.loads(adapter_detail).get("upstream_ok"))
    except ValueError:
        upstream_ok = False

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
        "calls_10m": calls_10m or 0,
        "calls_60m": calls_60m or 0,
        "err_10m": err_10m or 0,
        "err_60m": err_60m or 0,
        "quota_10m": quota_10m or 0,
        "quota_60m": quota_60m or 0,
        "active_users_10m": active_users_10m or 0,
        "active_users_60m": active_users_60m or 0,
        "models_60m": models_60m,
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
    # 适配器返回了 HTTP 状态码，说明进程活着，失败的是它到上游的探测；
    # 连状态码都没有才是真的不可达。
    if not metrics["adapter_ok"] and metrics["adapter_status"]:
        alerts.append(
            {
                "key": "upstream-down",
                "cooldown": 600,
                "subject": "上游语音接口不可用",
                "body": (
                    f"适配器健康检查返回 HTTP {metrics['adapter_status']}:\n"
                    + metrics["adapter_detail"]
                ),
            }
        )
    elif metrics["adapter_ok"] and not metrics["upstream_ok"]:
        alerts.append(
            {
                "key": "upstream-down",
                "cooldown": 600,
                "subject": "上游语音接口不可用",
                "body": "适配器健康检查失败:\n" + metrics["adapter_detail"],
            }
        )
    elif not metrics["adapter_ok"]:
        alerts.append(
            {
                "key": "adapter-down",
                "cooldown": 300,
                "subject": "语音适配器不可达",
                "body": "http://127.0.0.1:8090/healthz?deep=1 不可达:\n"
                + metrics["adapter_detail"],
            }
        )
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
    error_rate = metrics["err_10m"] / metrics["calls_10m"] if metrics["calls_10m"] else 0
    if metrics["err_10m"] >= thresholds["ERRORS_10M"] or (
        metrics["calls_10m"] >= 20 and error_rate >= 0.2
    ):
        alerts.append(
            {
                "key": "error-rate",
                "cooldown": int(thresholds["COOLDOWN_SECONDS"]),
                "subject": f"错误率异常: 10 分钟 {metrics['err_10m']} 条",
                "body": (
                    f"最近 10 分钟调用 {metrics['calls_10m']} 次，错误 {metrics['err_10m']} 条，"
                    f"错误率 {error_rate:.0%}。"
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
    return alerts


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
        log(f"mail failed: {type(exc).__name__}: {exc}")
        return False
    log(f"mail sent to {', '.join(recipients)}: {subject}")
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
    return (
        f"用户总数: {metrics['total_users']}\n"
        f"近 24 小时新增: {metrics['new_24h']}\n"
        f"近 1 小时调用: {metrics['calls_60m']} 次，错误 {metrics['err_60m']}\n"
        f"近 1 小时活跃用户: {metrics['active_users_60m']}\n"
        f"近 1 小时消耗配额: {metrics['quota_60m']} (约 ¥{quota_cny:.2f} 面值)\n"
        f"热门模型: {models}\n"
        f"默认分组: {default_group}\n"
        f"无效分组: {invalid}\n"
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
    metrics = collect(con)
    alerts = evaluate(metrics, thresholds)
    state = load_state()

    if test:
        ok = send_mail(
            con,
            "测试邮件",
            "这是一封测试邮件，收到即表示监控告警通道正常。\n\n" + summary_body(metrics),
        )
        log("test mail ok" if ok else "test mail failed")
        return 0 if ok else 1

    if dry:
        for alert in alerts:
            print("ALERT", alert["key"], alert["subject"])
        print(json.dumps({k: metrics[k] for k in ("new_10m", "new_60m", "calls_10m", "err_10m", "active_users_10m", "disk_percent")}, ensure_ascii=False))
        return 0

    now = metrics["now"]
    sent = 0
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
