#!/usr/bin/env python
"""通过阿里云轻量应用服务器（swas-open）的云助手通道在实例上执行命令。

这是本机访问首尔生产实例的唯一方式；SSH 在该链路上不可用（见 README「已排除的死路」）。

用法:
    python swas_exec.py "命令"
    python swas_exec.py --file script.sh          # 远端 shell 脚本
    python swas_exec.py --py-file script.py       # 远端 python3 脚本
    python swas_exec.py --timeout 300 "长命令"

凭据与实例参数按以下顺序读取：环境变量 → migrate/.env（本机私有，已被 .gitignore 排除）。
"""
from __future__ import annotations

import argparse
import base64
import gzip
import os
import sys
import time

# 云助手单条命令的内容上限约 16KB，超过会被拒绝（CmdContent.ExceedLimit）。
# 留一点余量，超过阈值就自动 gzip + base64 后再执行。
MAX_COMMAND_BYTES = 14000
HARD_LIMIT_BYTES = 16000

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))


def load_env_file(path: str) -> None:
    """读取 KEY=VALUE 形式的本地凭据文件；已存在的环境变量优先。"""
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip().strip("'\""))


load_env_file(os.path.join(SCRIPT_DIR, ".env"))

AK = os.environ.get("SWAS_AK", "")
SK = os.environ.get("SWAS_SK", "")
REGION = os.environ.get("SWAS_REGION", "ap-northeast-2")
INSTANCE = os.environ.get("SWAS_INSTANCE", "")


def client():
    # SDK 只在真正执行时导入，--help 不依赖 aliyun SDK。
    if not INSTANCE:
        raise SystemExit("缺少 SWAS_INSTANCE：在 migrate/.env 里配置实例 ID")
    from alibabacloud_swas_open20200601.client import Client as SwasClient
    from alibabacloud_tea_openapi import models as open_api_models

    cfg = open_api_models.Config(
        access_key_id=AK, access_key_secret=SK, region_id=REGION
    )
    # The SDK defaults to a 5 s connect/read timeout. Behind the local HTTP
    # proxy the Aliyun endpoint often needs longer, so both can be raised from
    # the environment (milliseconds).
    cfg.connect_timeout = int(os.environ.get("SWAS_CONNECT_TIMEOUT_MS", "5000"))
    cfg.read_timeout = int(os.environ.get("SWAS_READ_TIMEOUT_MS", "5000"))
    cfg.endpoint = f"swas.{REGION}.aliyuncs.com"
    return SwasClient(cfg)


def pack(content: str) -> str:
    """把命令压到云助手能接受的长度；短命令原样发送。"""
    raw = content.encode("utf-8")
    if len(raw) <= MAX_COMMAND_BYTES:
        return content
    blob = base64.b64encode(gzip.compress(raw)).decode("ascii")
    wrapped = (
        "d=$(mktemp)\n"
        f"echo '{blob}' | base64 -d | gzip -d > \"$d\"\n"
        'bash "$d"\n'
        "rc=$?\n"
        'rm -f "$d"\n'
        "exit $rc\n"
    )
    if len(wrapped.encode("utf-8")) > HARD_LIMIT_BYTES:
        raise SystemExit(
            f"命令压缩后仍有 {len(wrapped.encode('utf-8'))} 字节，超过云助手上限；"
            "请把脚本拆小，或先上传到服务器再执行。"
        )
    return wrapped


def run(content: str, timeout: int = 120, name: str = "dsh-exec", poll: int = 240) -> int:
    if not AK or not SK:
        print(
            "缺少 SWAS_AK / SWAS_SK：请写入 migrate/.env（已被 .gitignore 排除）"
            "或导出为环境变量。",
            file=sys.stderr,
        )
        return 1

    from alibabacloud_swas_open20200601 import models as m

    content = pack(content)
    c = client()
    resp = c.run_command(
        m.RunCommandRequest(
            region_id=REGION,
            instance_id=INSTANCE,
            name=name,
            command_content=content,
            type="RunShellScript",
            timeout=timeout,
        )
    )
    invoke_id = resp.body.invoke_id
    print(f"[invoke] {invoke_id}", flush=True)
    deadline = time.time() + poll
    while time.time() < deadline:
        time.sleep(3)
        r = c.describe_command_invocations(
            m.DescribeCommandInvocationsRequest(
                region_id=REGION, instance_id=INSTANCE, invoke_id=invoke_id
            )
        )
        for inv in r.body.command_invocations or []:
            for inst in inv.invoke_instances or []:
                status = getattr(inst, "invocation_status", "")
                if status in ("Success", "Failed", "Timeout", "Aborted"):
                    print(
                        f"[status] {status} exit={getattr(inst, 'exit_code', None)} "
                        f"err={getattr(inst, 'error_code', '')}"
                    )
                    output = getattr(inst, "output", "") or ""
                    if output:
                        print("--- output ---")
                        print(output)
                    return 0 if status == "Success" else 1
    print("[timeout] 等待结果超时")
    return 2


def read_input(args: argparse.Namespace) -> str:
    if args.file:
        return open(args.file, encoding="utf-8").read()
    if args.py_file:
        body = open(args.py_file, encoding="utf-8").read()
        return "python3 - <<'PYEOF'\n" + body + ("\n" if not body.endswith("\n") else "") + "PYEOF\n"
    if args.command:
        return args.command
    return sys.stdin.read()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="通过云助手在轻量应用服务器上执行命令（不要用 SSH）"
    )
    parser.add_argument("command", nargs="?", default="", help="要执行的 shell 命令")
    parser.add_argument("--file", help="从文件读取 shell 命令")
    parser.add_argument("--py-file", help="从文件读取 python3 脚本并在远端执行")
    parser.add_argument("--timeout", type=int, default=120, help="远端命令超时秒数")
    parser.add_argument("--poll", type=int, default=240, help="本地等待秒数")
    parser.add_argument("--name", default="dsh-exec", help="云助手命令名称")
    args = parser.parse_args()

    content = read_input(args)
    if not content.strip():
        print("没有命令可执行")
        return 1
    return run(content, timeout=args.timeout, poll=args.poll, name=args.name)


if __name__ == "__main__":
    raise SystemExit(main())
