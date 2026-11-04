# 克隆音色的使用与 API 调用

## 0. 普通用户怎么用（完全不需要 API）

绝大多数用户只需要网页，不需要看后面的任何接口说明：

1. 打开「音色工坊」。
2. 在音色下拉里选「我的克隆音色」里自己的音色（克隆完成后会自动选中）。
3. 输入想让它读的文字，点「生成语音」。
4. 生成后可以试听；点「下载 MP3」保存到电脑或手机，直接拖进剪映等软件当配音；
   也可以点分享按钮，把链接发给别人。

克隆时选择「只有我能用」或「站内所有人都能用」，之后在「自定义音色」卡片上
随时可以切换。Voice ID、API Key、curl 这些只是给要把音色接进自己程序的开发者
用的，普通用户不需要。

## 1. 克隆并拿到 Voice ID

1. 登录后进入「音色工坊」（`/voice-studio`）。
2. 点「克隆音色」，上传 10 秒～5 分钟、小于 20 MB 的 MP3 / WAV / M4A 录音。
3. 选择可见性：
   - **公开**：全站用户都能在音色列表里看到并使用。
   - **私有**：只有你自己能看到和使用，其他用户调用会得到 403。
4. 提交后音色进入「处理中」，通常几分钟后完成，完成后自动选中。
5. 在「自定义音色」卡片上点复制按钮，或从 `GET /api/user/voices?model=<模型>` 的
   `voice_id` 字段，拿到形如 `d66c92f7-4876-4414-a2e4-73ef383648f0` 的 Voice ID。

## 2. 通过 API 合成

先登录本站，在「令牌」（`/keys`）新建并启用 API Key。下面使用的是本站 Key，
不是 ElevenLabs 或 MiniMax 官网的 Key。Key 放在请求头，不要放进 URL。

克隆音色和预设音色走同一个 OpenAI 兼容接口，`voice` 填 Voice ID 即可；
服务端会按 Voice ID 自动路由到 MiniMax，不需要额外指定模型或供应商。

```bash
curl -X POST https://anxforever.shop/v1/audio/speech \
  -H "Authorization: Bearer $NEW_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "eleven-v4",
    "voice": "d66c92f7-4876-4414-a2e4-73ef383648f0",
    "input": "你好，这是用我克隆的音色合成的。",
    "voice_settings": {"speed": 1.0, "pitch": 0, "vol": 1.0}
  }' \
  --output sample.mp3
```

- `model`：价格页当前可用的语音模型，例如 `eleven-v4`、`eleven-v4-turbo` 或 `tts-1`。
  只影响计费档位和默认音色，不影响克隆音色的供应商。
- `voice`：克隆音色的 Voice ID（UUID）。
- `input`：要合成的文本，上限见对应模型（通常 10,000 字符）。
- `voice_settings`：克隆音色走 MiniMax，只认 `speed`、`pitch`、`vol`；
  ElevenLabs 的 `stability` / `style` / `similarity_boost` 会被忽略。
- `speed`：顶层简写，等价于 `voice_settings.speed`。

返回体是音频字节流（MP3），不是 JSON。

## 3. 私有音色的权限

- 私有音色只会出现在创建者（和管理员）的音色列表里。
- 其他用户拿 Voice ID 直接调用 `/v1/audio/speech` 会返回：

  ```json
  {"error": {"message": "该音色是私有的，只有创建者可以使用", "type": "..."}}
  ```

  状态码 `403`。
- 切换可见性：

  ```http
  POST /api/user/voices/{voice_id}/visibility
  Content-Type: application/json
  Authorization: Bearer <登录会话或 Access Token>

  {"visibility": "private"}
  ```

- 删除音色（仅创建者或管理员）：

  ```http
  DELETE /api/user/voices/{voice_id}?model=eleven_v4
  ```

## 4. 计费

克隆动作本身不扣费；每次合成按字数计费，规则和预设音色一致
（见「价格」页对应模型）。私有音色与公开音色计费相同。

## 5. 常见错误

| 现象 | 原因 |
|---|---|
| `unknown model` | `model` 不是站内语音模型 |
| `input is required` | 文本为空 |
| `输入音色 ID 对应的音色不存在` / 上游 404 | Voice ID 写错或音色已删除 |
| `403 该音色是私有的，只有创建者可以使用` | 用了别人的私有音色 |
| `429 server busy` | 并发合成排队已满，稍后重试 |

## 6. 在 SillyTavern（酒馆）等 RP 软件里使用

这类软件通常不会从服务端拉音色列表，要选 OpenAI 兼容的 TTS 提供方并手填 Voice ID。
以 SillyTavern 为例：

1. 扩展设置 → TTS → 启用，Provider 选 **OpenAI-Compatible**（不是内置的 OpenAI，
   它的音色是写死的六个）。
2. Provider Endpoint 填完整地址 `https://anxforever.shop/v1/audio/speech`。
3. API Key 填本站创建的密钥，Model 填 `eleven-v4` 或 `tts-1`。
4. Available Voices 填自己的克隆 Voice ID（多个用英文逗号分隔）。
5. Apply 之后在 Voice Map 里给角色指定该音色。

如果客户端只支持 ElevenLabs / MiniMax，但允许填写 API 域名，可以选择 ElevenLabs，
按下面的兼容接口配置。上游地址写死、完全不能自定义域名的客户端无法指向本站。

## 7. ElevenLabs 协议客户端（含只有 ElevenLabs / MiniMax 的客户端）

| 配置项 | 填写方式 |
|---|---|
| 渠道 / Provider | ElevenLabs |
| API 域名 | `anxforever.shop`；如果输入框要求完整 URL，填 `https://anxforever.shop` |
| API Key | 本站「令牌」页创建的 Key |
| 模型 ID | `eleven_multilingual_v2` 或从「拉取模型」结果中选择 |
| 音色 | 公共音色列表中的音色，或 `my-clone`（自己的最新已完成克隆） |
| 输出格式 | MP3；常见客户端默认值是 `mp3_44100_128` |

这里填写的是站点根域名，不要填 `/v1/audio/speech`。客户端会按 ElevenLabs 协议
自行拼接模型、音色和合成路径。

```bash
curl --fail-with-body --max-time 180 \
  'https://anxforever.shop/v1/text-to-speech/my-clone?output_format=mp3_44100_128' \
  -H "xi-api-key: $NEW_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"text":"你好，这是一次语音测试。","model_id":"eleven_multilingual_v2"}' \
  --output sample.mp3
```

`my-clone` 由本站根据调用 Key 解析为该账号自己的克隆。账号没有完成的克隆时会返回
明确错误；也可以直接填写自己的 Voice ID。公共音色列表不会泄露其他人的私有克隆
名称和真实 ID。克隆音色的实际供应渠道是 MiniMax；使用 ElevenLabs 格式调用，不会
把它变成 ElevenLabs 官方克隆音色。

支持的发现和合成路径：

- `GET /v1/models`：使用 `xi-api-key` 时返回 ElevenLabs 格式的模型列表。
- `GET /v1/voices`、`GET /v2/voices`：公共音色和克隆占位项；v2 支持搜索和分页。
- `GET /v1/voices/{voice_id}`：公共音色或 `my-clone` 的详情。
- `POST /v1/text-to-speech/{voice_id}`：返回 MP3 音频字节，不是 JSON。
- `POST /v1/text-to-speech/{voice_id}/stream`：接受该路径，但仍等待整段 MP3 生成后返回。

### 当前兼容边界与报错

- 这是基础 HTTP 协议兼容，不涵盖 ElevenLabs 官方的所有功能，也没有实现 MiniMax
  原生 API 协议。客户端在本次配置中应选择 ElevenLabs。
- 不提供实时 WebSocket 或低延迟分块生成。上游排队时需要等待；客户端超时应至少
  留出几十秒，长文本可能更久。
- 返回上游原始 MP3，不承诺按 `output_format` 精确重采样或改变码率；PCM、WAV 等
  非 MP3 格式会明确拒绝。
- 未知模型不会自动换成另一模型。ElevenLabs 协议使用 `eleven_multilingual_v2`
  这类下划线 ID；OpenAI 兼容接口使用 `eleven-multilingual-v2` 这类连字符名称。
- 401：核对本站 Key 的启用状态、有效期和可用额度；模型列表是公开能力信息，
  能拉到模型并不证明该 Key 可以成功合成。
- 音色不存在：从当前音色库重新选择，或检查自己的克隆是否完成。保留报错时间及
  请求 ID 供客服查日志，不要发送完整 Key。

接口契约参考：[模型列表](https://elevenlabs.io/docs/api-reference/models/list)、
[音色列表](https://elevenlabs.io/docs/api-reference/voices/search)、
[语音合成](https://elevenlabs.io/docs/api-reference/text-to-speech/convert)。
