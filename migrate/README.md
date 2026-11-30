# new-api 迁移到阿里云首尔：记录与方法沉淀

迁移完成时间：2026-10-31

## 最终状态

| 项 | 值 |
|---|---|
| 实例 | 阿里云轻量应用服务器（实例 ID 见本机 `migrate/.env` 的 `SWAS_INSTANCE`，不入库） |
| 公网 IP | 47.80.16.126（ap-northeast-2 首尔） |
| 系统 | Ubuntu 22.04.5 LTS / 2C 1.6G / 40G |
| 版本 | new-api v1.0.0-rc.47（官方最新） |
| 安装路径 | `/opt/new-api`，数据 `/opt/new-api/data/new-api.db` |
| 运行方式 | systemd `new-api.service`，已 enable |
| 反向代理 | nginx `new-api.stylekit.top` → 127.0.0.1:3000 |
| 数据 | 16 渠道 / 20 用户 / 37 token / 21669 日志，integrity ok |

## 接入方式（唯一可用，已沉淀为脚本）

**走云助手 `RunCommand`，不要碰 SSH。** 这是本机访问该实例的唯一通道。

`migrate/swas_exec.py` 封装了完整流程（在仓库根目录执行）：

```bash
python migrate/swas_exec.py "uname -a"
python migrate/swas_exec.py --file /tmp/script.sh --timeout 300
python migrate/swas_exec.py --py-file deploy/check-quota.py   # 远端用 python3 执行
```

常用运维：

```bash
# 看服务状态
python migrate/swas_exec.py "systemctl is-active new-api vibi-tts vibi-eleven nginx"

# 只读查库（WAL 模式用 mode=ro，别直接 cp）
python migrate/swas_exec.py "python3 -c \"import sqlite3; c=sqlite3.connect('file:/opt/new-api/data/new-api.db?mode=ro', uri=True); print(c.execute('select [group], count(*) from users group by [group]').fetchall())\""

# 重启并确认
python migrate/swas_exec.py "systemctl restart new-api && sleep 3 && systemctl is-active new-api"
```

要点，全部是踩出来的：

- 凭据放在 `migrate/.env`（`SWAS_AK` / `SWAS_SK`，已被 `.gitignore` 的 `.env` 规则排除），或走同名环境变量。**不要把 AK/SK 写回脚本。**
- 轻量应用服务器属于 **swas-open** 产品，不是 ECS。`workbench list` / ECS `DescribeInstances` 都看不到它。
- SDK：`alibabacloud_swas_open20200601`，端点 `swas.{region}.aliyuncs.com`。
- `RunCommandRequest` 的参数名是 `command_content`，不是 `command`。
- `type` 必须是 `RunShellScript`（`Shell`、`shell` 都会被拒）。
- `name` 是必填项。
- 单条命令内容上限约 **16KB**，超了报 `CmdContent.ExceedLimit`。脚本现在会在超过 14KB 时自动 gzip + base64 后执行；压缩后仍超限则会明确报错，此时应把脚本拆小或先落到服务器。
- 结果从 `describe_command_invocations(invoke_id=...)` 取，路径是 `command_invocations[0].invoke_instances[0]`，字段 `output` / `exit_code` / `invocation_status` / `error_code`。
- 前提：实例上 `aliyun.service` 必须在跑。它是通道载体，`ClientNotRunning` 就是它没起来。

## 已排除的死路（不要再试）

1. **SSH 直连**：22 和 2222 都在 `kex_exchange_identification` 阶段被断；服务器 tcpdump 期间 `0 packets captured`，包根本没到机器。换端口、重装 sshd、放行 iptables、解封 fail2ban、卸安全组件全部无效。这是链路上的 SSH 协议干扰，不是服务器问题。
2. **调换 2222 端口**：同样被掐，说明不是端口定向拦截。
3. **Workbench CLI**：面向 ECS，轻量实例查不到。
4. **卸载 aegis**：不但没解决 SSH，还干掉云助手通道，导致 `ClientNotRunning`。aegis 与 SSH 阻断无关。

## 迁移步骤（可复现）

```bash
# 1. 老库一致性快照（在旧机执行，WAL 模式必须用 .backup 而不是 cp）
sqlite3 /www/new-api/data/new-api.db ".backup /tmp/snap.db"

# 2. 新机下载官方二进制并校验
curl -L -o /tmp/new-api.bin https://github.com/QuantumNous/new-api/releases/download/v1.0.0-rc.47/new-api-v1.0.0-rc.47
sha256sum /tmp/new-api.bin   # 9862deb7...7c534c

# 3. 安装
install -m 0755 /tmp/new-api.bin /opt/new-api/new-api
useradd -r -s /usr/sbin/nologin new-api
mkdir -p /opt/new-api/{data,logs}

# 4. env + systemd（见 deploy/install.sh）
# 注意：单机不配 REDIS_CONN_STRING，用内存缓存

# 5. 停服换库（必须同时清掉 -wal / -shm）
systemctl stop new-api
rm -f /opt/new-api/data/new-api.db-wal /opt/new-api/data/new-api.db-shm
install -m 0640 -o new-api -g new-api /tmp/snap.db /opt/new-api/data/new-api.db
systemctl start new-api

# 6. 验证
curl -s http://127.0.0.1:3000/api/status
```

## 发布二进制（没有 SSH/scp 时）

SWAS 的云助手 SDK 没有 `SendFile`，单条命令又只有约 16KB，所以**二进制不能直接塞进命令**。
可行流程是：本机构建 → 传到服务器能访问的 HTTP 地址 → 服务器自己下载并安装。

### 一键发布：`scripts/deploy-seoul.ps1`

```powershell
powershell -File scripts/deploy-seoul.ps1 -Note "what changed"

# 只验证上传/下载链路，不碰服务器
powershell -File scripts/deploy-seoul.ps1 -Binary .\new-api-linux-amd64 -DryRun

# 复用已构建的二进制 / 跳过前端构建 / 保留 R2 对象
powershell -File scripts/deploy-seoul.ps1 -Binary .\new-api-linux-amd64 -Note "hotfix"
powershell -File scripts/deploy-seoul.ps1 -SkipWebBuild -Note "backend only"
powershell -File scripts/deploy-seoul.ps1 -KeepRemote
```

脚本做的事：

1. `bun run build` + `GOOS=linux GOARCH=amd64 go build`（可用 `-Binary` 跳过）；
2. 上传到 R2 桶 `chatgpt2api-images` 的 `releases/` 下，通过
   `https://img.anxforever.cn/releases/...` 提供下载（随机后缀，装完即删）；
3. 云助手执行远端脚本：`curl` 下载 → `sha256sum -c` → 备份旧二进制 →
   替换 → `systemctl restart` → 检查 `systemctl is-active` 与 `/api/status`；
   起不来或状态码不是 200 会自动回滚到备份；
4. 成功后才删除 R2 对象（`-KeepRemote` 可保留）。

注意：R2 对象在安装窗口内是公开可下载的（域名 `img.anxforever.cn` 本来就是公开静态资源域），
所以 key 带随机后缀，并在安装后立即删除。失败时会保留对象，方便重试。

### 手工流程（脚本不可用时）

```bash
# 1. 本机构建（示例）
cd web && bun run build && cd ..
GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build \
  -ldflags "-X 'github.com/QuantumNous/new-api/common.Version=v0.0.0+$(git rev-parse --short HEAD)'" \
  -o new-api-linux-amd64 .

# 2. 把 new-api-linux-amd64 放到一个服务器可下载的地址（R2 / OSS / 临时对象存储），
#    拿到 URL。公开可读的地址用完即删，别长期挂着。
```

远端安装脚本（存成 `install.sh`，用 `python migrate/swas_exec.py --file install.sh --timeout 300` 执行）：

```bash
set -e
URL='<第 2 步拿到的 URL>'
TS="$(date +%Y%m%d-%H%M%S)"
curl -fsSL -o /tmp/new-api.new "$URL"
chmod 0755 /tmp/new-api.new
cp /opt/new-api/new-api "/opt/new-api/new-api.bak-$TS"
mv /tmp/new-api.new /opt/new-api/new-api
chown new-api:new-api /opt/new-api/new-api
systemctl restart new-api
sleep 3
systemctl is-active new-api
curl -s -o /dev/null -w 'status=%{http_code}\n' http://127.0.0.1:3000/api/status
```

注意：不要为了“修 SSH”去卸载 aegis，上次这么干直接干掉了云助手通道（`ClientNotRunning`）。

## 兼容性结论（换官方版是安全的）

- 旧库 16 个渠道全是官方类型：OpenAI(1) ×8、Anthropic(14) ×6、AdvancedCustom(58) ×1、GLM(16) ×1。自定义的 Zark Lab(61) 一个都没在用。
- `model/user.go` 的改动只是格式化对齐，密码哈希未变，用户可直接登录。
- `system_tasks` 官方版也有同名表，AutoMigrate 正常接管。
- 唯一丢失：自定义 `invitation_codes` 表变成孤儿表，数据仍在库里，只是没有前端入口。

## 迁移收尾状态（2026-11-02）

- 京东云旧站已确认废弃，不再部署、不再观察；旧的 SSH 别名与 `scripts/deploy-stylekit.*` 已清理。
- 首尔站发布统一用 `scripts/deploy-seoul.ps1`（见「发布二进制」）。
