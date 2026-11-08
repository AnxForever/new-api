# 语音工坊

语音工坊（Playground 的 Voice 模式）把文本转成语音。长文本与发音这两项能力
完全在前端完成，服务端仍只接收一段纯文本，因此对 Go 与 Worker 两套后端的行为
一致。

## 长文本分段

编辑器最多 10,000 字符。右上角的分段控件决定文本怎样切成多个请求：

| 设置 | 行为 |
|---|---|
| 每段字符数（500 / 1000 / 2000） | 单次合成的目标上限，超过后自动切分 |
| 按句切分 | 以 `。！？!?；;…` 断句，尽量把整句装进一段；段落之间不会合并 |
| 每行一段 | 每个非空行单独成段，适合台词、分镜脚本 |

只有一个分段时，「生成语音」按钮行为不变。多个分段时按钮变为「生成全部 N
段」，按顺序逐段合成：每段都是独立的音频文件，不做音频拼接，生成完成后按
1…N 的顺序排在列表前面。生成过程中可以取消，已完成的分段会保留。

单次批量最多 24 段（`MAX_GENERATIONS`）；超出部分需要再次点击生成。每段音频
都是浏览器内的 object URL，最多保留最近 24 条，更早的会自动释放。

## 发音词典

TTS 引擎朗读缩写、专有名词时经常不一致。发音词典在**合成前**对文本做字面
替换，不改变编辑器里的原文：

```text
GPT   → G P T
Claude → 克劳德
```

规则按原始词长度从长到短应用，所以 `GPT-4` 不会被 `GPT` 提前截断。规则随
语音设置一起保存在浏览器本地（与其他语音设置共用存储），最多 30 条，单侧
最长 100 字符；来源为空的行在合成时忽略，方便先加一行再慢慢填。

词典同样作用于聊天回复的「朗读」功能，而不只是工坊里的生成。

## 云端历史

每次合成成功后，前端会把音频和元数据一起上传到
`POST /api/user/voice-generations`，历史因此跨浏览器、跨设备保留：

| 接口 | 鉴权 | 作用 |
|---|---|---|
| `GET /api/user/voice-generations` | 用户 | 最近 24 条元数据，不含音频字节 |
| `POST /api/user/voice-generations` | 用户 | multipart 上传音频与文本、模型、音色、分段序号 |
| `GET /api/user/voice-generations/:id/audio` | 用户（仅本人） | 下载音频；前端取回 Blob 后播放或导出 |
| `DELETE /api/user/voice-generations/:id` | 用户（仅本人） | 删除记录与音频文件 |
| `POST /api/user/voice-generations/:id/share` | 用户（仅本人） | 生成/复用分享 token |
| `DELETE /api/user/voice-generations/:id/share` | 用户（仅本人） | 停止分享，旧链接立即失效 |
| `GET /api/voice/share/:token/audio` | 公开 | 凭 token 播放分享的音频 |

**存储位置**：音频不写数据库，默认放在 `/data/voice-history/<用户ID>/<uuid>.mp3`
（检测到 `/data` 目录时，与官方 compose 的卷一致），否则退回工作目录下的
`data/voice-history`。可用 `VOICE_HISTORY_DIR` 覆盖。多实例部署需要把该目录
放在共享卷上，否则另一台实例会读不到音频。

**限额**：单个音频最大 32 MB（与适配器的下载上限一致）；每个用户保留最近 60
条，超出后服务端删除最旧的记录和文件。上传失败不会影响本次生成，音频仍可在
当前页面播放，只是不会出现在云端历史里。

**分享**：分享链接是 64 位十六进制随机 token，不带用户身份；所有者可以随时
停止分享。token 只暴露音频，不暴露文本和其他记录。停止分享后，已经打开的页面
仍可能播放浏览器缓存中的副本（`Cache-Control: private, max-age=3600`）。

## 克隆音色的可见性

克隆音色提交时可以选**公开**或**私有**，未选择时按**私有**创建：

- 私有（默认）：只出现在创建者（和管理员）的列表里；其他用户即使拿到 Voice ID，
  调用 `/v1/audio/speech` 也会被拒绝（403）。
- 公开：全站用户都能在「克隆音色」分组里看到并使用。

可见性保存在 `user_voices.visibility`，只影响本站目录与调用权限，不改变上游
音色本身。所有者可以在「自定义音色」卡片上随时切换；创建者/管理员可以删除。
升级前的历史音色默认按公开处理。

管理接口：

| 接口 | 鉴权 | 作用 |
|---|---|---|
| `POST /api/user/voices/clone?visibility=private` | 用户 | 克隆并设置可见性 |
| `POST /api/user/voices/:id/visibility` | 所有者/管理员 | 切换公开与私有 |

用户如何通过 API 调用克隆音色（Voice ID、请求示例、计费与错误码）见
[voice-cloning-api.md](voice-cloning-api.md)。

## 相关代码


- `web/src/features/playground/lib/voice/speech-segments.ts`：分段与替换的纯函数。
- `web/src/features/playground/hooks/use-playground-voice.ts`：批量队列、进度与
  音频 URL 生命周期。
- `web/src/features/playground/components/voice/playground-voice.tsx`：编辑器与
  分段控件。
- `controller/voice_history.go`、`model/voice_generation.go`、
  `service/voice_history.go`：云端历史的接口、元数据与文件存储。
