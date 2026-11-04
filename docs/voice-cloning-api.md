# 克隆音色的 API 调用

给用户看的说明：克隆完音色之后，怎么在网页里选，怎么通过 API 调用。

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
