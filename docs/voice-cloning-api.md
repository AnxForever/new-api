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

克隆音色和预设音色走同一个 OpenAI 兼容接口，`voice` 填 Voice ID 即可；
服务端会按 Voice ID 自动路由到 MiniMax，不需要额外指定模型或供应商。

```bash
curl -X POST https://anxforever.shop/v1/audio/speech \
  -H "Authorization: Bearer $NEW_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "eleven_v4",
    "voice": "d66c92f7-4876-4414-a2e4-73ef383648f0",
    "input": "你好，这是用我克隆的音色合成的。",
    "voice_settings": {"speed": 1.0, "pitch": 0, "vol": 1.0}
  }' \
  --output sample.mp3
```

- `model`：任意文本转语音模型（`eleven_v4`、`eleven_v4_turbo`、`tts-1` 等），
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
3. API Key 填 `sk-` 开头的密钥，Model 填 `eleven_v4` 或 `tts-1`。
4. Available Voices 填自己的克隆 Voice ID（多个用英文逗号分隔）。
5. Apply 之后在 Voice Map 里给角色指定该音色。

只支持 ElevenLabs 协议、或音色只能从固定下拉里选的软件无法使用克隆音色，这时
改用网页生成 MP3 再导入。
