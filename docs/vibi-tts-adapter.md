# Vibi 语音通道：New API 接入说明

本目录的 `cmd/vibi-tts` 是一个极小的同步适配器，把 Vibi 的**异步任务接口**转换成
New API 需要的**同步音频接口**：

```
RP 客户端 → New API /v1/audio/speech → vibi-tts → Vibi 提交任务 → 轮询 → 下载 MP3
```

## 为什么必须要有它

- New API 的语音转发要求上游直接返回 `200 + 音频字节`。
- Vibi 返回 `202 {"id":"…","status":"pending"}`，音频要再查 `/v1/history/{id}` 才拿得到。
- 只在 New API 里改渠道地址或模型映射无法完成这个转换。
接线可以手动在后台点，也可以跑一次脚本（幂等，重复执行只更新同一个渠道）：

```sh
python scripts/setup-vibi-voice.py \
  --base http://127.0.0.1:3000 \
  --token "$ACCESS_TOKEN" --user-id 1 \
  --shim http://127.0.0.1:8090 \
  --v4-price 80 --turbo-price 45 \
  --new-user-quota 20000
```

脚本会创建（或复用）`vibi-tts` 渠道，把 `eleven-v4` / `eleven-v4-turbo` 的字符单价合并进
`ModelRatio`，把两者的 `AudioRatio` 置 0，并把注册赠送额度写成 `--new-user-quota`。

## 运行

```sh
GOARCH=amd64 go build -o vibi-tts ./cmd/vibi-tts

export VIBI_API_KEY='vibi 控制台 → API Docs 里取得的 xi-api-key'
export VIBI_VOICE_ID='hpp4J3VqNfWAUOO0d1Us'   # 默认音色，可换成任意 Vibi 音色 ID
./vibi-tts --listen 127.0.0.1:8090
```

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `VIBI_API_KEY` | 必填 | Vibi 的 API Key，只放在适配器一侧，不要写进 New API 渠道 |
| `VIBI_VOICE_ID` | 必填 | 未在请求里指定 `voice` 时使用的音色 |
| `VIBI_BASE_URL` | `https://api.vibi.pro` | 上游地址 |
| `VIBI_LANGUAGE_CODE` | `zh` | 上游要求的语言代码 |
| `VIBI_POLL_INTERVAL` | `1s` | 轮询间隔 |
| `VIBI_POLL_TIMEOUT` | `90s` | 单个任务的等待上限 |
| `VIBI_PROXY_URL` | 读 `HTTPS_PROXY` | 上游走代理，例如 `http://127.0.0.1:7890`；机房里没有系统代理时用它 |
| `LISTEN_ADDR` | `127.0.0.1:8090` | 监听地址；只绑回环，由 New API 访问 |

## 在 New API 里加渠道

1. **渠道类型**：OpenAI（类型 1）。
2. **Base URL**：`http://127.0.0.1:8090`（只填 origin，不要带 `/v1`）。
3. **密钥**：任意非空字符串（适配器用 `VIBI_API_KEY`，不读这个字段）。
4. **模型**：脚本会写全 10 个文字转语音模型；上游那两个 `*_sts_v2` 是变声（语音转语音），不能走这个接口。
   标准档：`eleven-v4`、`eleven-v3`、`eleven-multilingual-v2`、`eleven-storytel-v2`；
   半价档：`eleven-v4-turbo`、`eleven-v3-conversational`、`eleven-flash-v2.5`、`eleven-turbo-v2.5`、`eleven-turbo-v2`、`eleven-flash-v2`。
5. 关闭该渠道的自动重试或保持默认：适配器只在**提交失败**时返回 502（重试安全）；
   **轮询超时**返回 504，New API 不会重试，避免重复扣上游积分。

## 计费

按字符计费，`Price=7.3`、`QuotaPerUnit=500000` 时：

```
ModelRatio = 目标价格(元/千字符) × 500000 ÷ (1000 × 7.3)
```

| 模型 | 建议零售价 | ModelRatio | 需同时设置 |
|---|---:|---:|---|
| `eleven-v4` | ¥80/百万字符 | 5.48 | `AudioRatio=0`，`ModelPrice` 留空 |
| `eleven-v4-turbo` | ¥45/百万字符 | 3.08 | 同上 |
| `eleven-v3` / `eleven-multilingual-v2` / `eleven-storytel-v2` | ¥80/百万字符 | 5.48 | 同上 |
| `eleven-v3-conversational` / `eleven-flash-v2.5` / `eleven-turbo-v2.5` / `eleven-turbo-v2` / `eleven-flash-v2` | ¥45/百万字符 | 3.08 | 同上 |

- 必须设 `AudioRatio=0`，否则会按音频时长再收一遍。
- 必须不设 `ModelPrice`，否则变成按次固定价，字符计费失效。
- 模型名不要含 `gpt`，否则 New API 改用分词器计数，按字符计费会失真。

## 上游成本（2026-11-01 实测）

| 模型 | 上游倍率 | 说明 |
|---|---:|---|
| `eleven_v4` | 1 积分/字符 | 2 字符实测扣 2 积分 |
| `eleven_v4_turbo` | 0.5 积分/字符 | 与 Flash/Turbo 同档 |

300 万积分按 $25.86 进货时，v4 成本约 ¥61/百万字符，Turbo 约 ¥31。
小包（30 万 $5.68）成本 ¥134/百万，只适合验货，不适合零售。

## 已知边界

- 上游是排队生成：短句约 3 秒量级，长句更久；适配器不提供流式播放。
- 超时后上游任务可能继续完成并扣积分，因此超时返回 504、不做自动重试。
- 一次请求一个任务；多角色对白需要客户端逐条调用并自行缓存音频。

## 部署位置（重要）

Vibi 的 API 在 Cloudflare 后面，会按 TLS/浏览器指纹拦截非浏览器客户端。本机实测：

- 直连 `api.vibi.pro`：TLS 握手被重置（`EOF`）；
- 走本地代理：`403 error code: 1010`（Cloudflare 拒绝该客户端指纹）。

适配器已带浏览器 UA 与 `Accept` 头，但仍可能被指纹规则拦下。**部署前先在实际主机上跑一次
`curl -sS -o /dev/null -w '%{http_code}' -H "xi-api-key: …" https://api.vibi.pro/v1/auth/me`**，
返回 `200` 才说明该主机被上游接受。Seoul 节点与家宽结果可能不同，必须以实测为准。

如果目标主机被拦，只有三条路：换一台上游接受的出口；给适配器加 TLS 指纹模拟（uTLS）；或改用
OpenAI 兼容的上游（如 Oxyy/OpenRouter，报价更高但协议是同步的）。

## 凭证

`VIBI_API_KEY` 只放在适配器进程，不写进 New API 渠道、不进仓库。泄露后到 Vibi 控制台
「API Docs → Regenerate API key」轮换。
