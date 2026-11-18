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
   - **私有**（默认）：只有你自己能看到和使用，其他用户调用会得到 403。
   - **公开**：全站用户都能在音色列表里看到并使用。
4. 提交后音色进入「处理中」，通常几分钟后完成，完成后自动选中。
5. 在「自定义音色」卡片上点复制按钮，或从音色 API 响应中的 voice_id 字段取得自己的 Voice ID。

## 1.1 官方引擎（效果更好，名额有限）

「克隆音色」对话框里多了一个「引擎」选项，默认是**标准**（上面说的那套，不限数量）。

选**官方**时，音色做在站点共用的 ElevenLabs 账号上：

- 效果更好，情绪标签（`[whisper]`、`[laughs]` 这类方块标签）能用。
- **只能在「语音-官方」分组使用**：建令牌时分组选「语音-官方」，按官方组价格计费。
  在别的分组里用它只会得到一条提示，不会扣费。
- 全站同时最多 30 个官方音色、每月最多新建或重建 95 次，所以每个人最多 2 个、
  30 天内最多新建或启用 5 次（这两个数是为了防止一个人把全站次数用光）。
- **7 天没用过的官方音色会被暂时收起**（为了给其他人腾名额）。收起时录音还留着，
  音色 ID 不变，站内会给你发一条通知。打开「音色工坊」，在这个音色上点「启用」，
  大约 10 秒就恢复；恢复会占用一次月度次数，所以**不会自动恢复**，得你自己点。
- 收起期间去合成，会返回一条说明，告诉你去哪里点「启用」，不会静默失败。
- 「只有我能用 / 站内所有人都能用」和标准引擎完全一样；改成公开前要勾选确认
  「这是我本人的声音或已获得授权」。

用 API 合成官方音色和用标准音色没有区别：`voice` 填音色 ID，令牌分组选「语音-官方」。
音色 ID 在启用前后都不变，客户端里不用改。

## 2. 通过 API 合成

先登录本站，在「令牌」（`/keys`）新建并启用 API Key。下面使用的是本站 Key，
不是 ElevenLabs 或 MiniMax 官网的 Key。Key 放在请求头，不要放进 URL。

克隆音色和预设音色走同一个 OpenAI 兼容接口，`voice` 填 Voice ID 即可；
服务端会按 Voice ID 自动路由到 MiniMax，不需要额外指定模型或供应商。

```bash
curl -X POST "$NEW_API_BASE_URL/v1/audio/speech" \
  -H "Authorization: Bearer $NEW_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "eleven-v4",
    "voice": "YOUR_VOICE_ID",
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

### 先查可用音色

不知道 `voice` 填什么、或遇到 `The selected voice was not found` 时，用同一个 API Key 列出
当前账号可用的音色（只包含公共音色和你自己的克隆，别人的私有克隆不会出现）：

```bash
curl "$NEW_API_BASE_URL/v1/voices?model=eleven-v4" \
  -H "Authorization: Bearer $NEW_API_KEY"
```

返回里每条音色的 `voice_id` 就是可以填进 `voice` 的值；`status` 不是完成状态的自有克隆
还合成不了。报错信息会直接写出被拒绝的那个 id，方便对照。网页用户不需要这一步，直接在
「音色工坊」的下拉里选即可。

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
| `官方克隆只能在 语音-官方 分组使用` | 令牌分组不对：把分组换成「语音-官方」 |
| `你的官方克隆『X』因为长时间没用被暂时收起了` | 打开「音色工坊」，在这个音色上点「启用」，约 10 秒后恢复 |
| `这个公开音色被作者暂时收起了` | 作者暂时把公开的官方音色收起了，换一个音色 |
| `本月官方克隆次数已用完，X月X日恢复` | 全站月度次数用完了，先用标准引擎 |

## 6. 在 SillyTavern（酒馆）等 RP 软件里使用

这类软件通常不会从服务端拉音色列表，要选 OpenAI 兼容的 TTS 提供方并手填 Voice ID。
以 SillyTavern 为例：

1. 扩展设置 → TTS → 启用，Provider 选 **OpenAI-Compatible**（不是内置的 OpenAI，
   它的音色是写死的六个）。
2. Provider Endpoint 填完整地址 $NEW_API_BASE_URL/v1/audio/speech。
3. API Key 填本站创建的密钥，Model 填 `eleven-v4` 或 `tts-1`。
4. Available Voices 填自己的克隆 Voice ID（多个用英文逗号分隔）。
5. Apply 之后在 Voice Map 里给角色指定该音色。

如果客户端只支持 ElevenLabs / MiniMax，但允许填写 API 域名，可以选择 ElevenLabs，
按下面的兼容接口配置。上游地址写死、完全不能自定义域名的客户端无法指向本站。

## 7. ElevenLabs 协议客户端（含只有 ElevenLabs / MiniMax 的客户端）

| 配置项 | 填写方式 |
|---|---|
| 渠道 / Provider | ElevenLabs |
| API 域名 | YOUR_NEW_API_DOMAIN；如果输入框要求完整 URL，填 https://YOUR_NEW_API_DOMAIN |
| API Key | 本站「令牌」页创建的 Key |
| 模型 ID | `eleven_multilingual_v2` 或从「拉取模型」结果中选择 |
| 音色 | 公共音色列表中的音色，或 `my-clone`（自己的最新已完成克隆） |
| 输出格式 | MP3；常见客户端默认值是 `mp3_44100_128` |

这里填写的是站点根域名，不要填 `/v1/audio/speech`。客户端会按 ElevenLabs 协议
自行拼接模型、音色和合成路径。

```bash
curl --fail-with-body --max-time 180 \
  "$NEW_API_BASE_URL/v1/text-to-speech/my-clone?output_format=mp3_44100_128" \
  -H "xi-api-key: $NEW_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"text":"你好，这是一次语音测试。","model_id":"eleven_multilingual_v2"}' \
  --output sample.mp3
```

`my-clone` 由本站根据调用 Key 解析为该账号自己的克隆。账号没有完成的克隆时会返回
明确错误；也可以直接填写自己的 Voice ID。New API 中已有按调用者解析别名并检查
音色归属的代码路径，但目前还没有使用获授权的真实私有克隆样本完成合成验收。公共
音色列表不会泄露其他人的私有克隆名称和真实 ID。克隆音色的实际供应渠道是 MiniMax；
使用 ElevenLabs 格式调用，不会把它变成 ElevenLabs 官方克隆音色。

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

## 8. MiniMax 格式客户端

如果客户端有 MiniMax TTS 模式，并允许自定义 API 域名，可选择 MiniMax 并填写站点根域名。下面展示的是 New API 提供的 MiniMax 格式兼容服务，不是把请求直接发给 MiniMax 官网；请使用本站 New API Key，New API 会用你账号里已配置的 Vibi MiniMax 通道处理请求。

此兼容服务是独立进程，与 8090 的 vibi-tts 服务分开部署。发布配置会将它监听在 127.0.0.1:8092，并把 HTTPS 的 /v1/t2a_v2 和 /v1/get_voice 精确路由到该服务。兼容服务未启用时，这两个公开路径不可用。

获取本站可用的 MiniMax 系统音色：

~~~bash
export NEW_API_BASE_URL='https://YOUR_NEW_API_DOMAIN'
export NEW_API_KEY='YOUR_NEW_API_KEY'

curl --fail-with-body \
  "$NEW_API_BASE_URL/v1/get_voice?voice_type=system&page=1&page_size=30" \
  -H "Authorization: Bearer $NEW_API_KEY"
~~~

合成请求示例：

~~~bash
curl --fail-with-body -X POST "$NEW_API_BASE_URL/v1/t2a_v2" \
  -H "Authorization: Bearer $NEW_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"speech-2.8-hd","text":"你好，这是一段语音测试。","voice_setting":{"voice_id":"YOUR_MINIMAX_VOICE_ID","speed":1,"pitch":0,"vol":1},"audio_setting":{"format":"mp3"}}' \
  -o response.json
~~~

这里的 voice_id 填系统音色列表里的 ID；自己的克隆音色可在 voice_type=voice_cloning 中使用 my-clone 占位名。New API 会按当前调用者解析别名并检查音色归属，但尚无获授权的真实私有克隆样本合成验收记录。兼容服务不会返回上游私人克隆 UUID。克隆样本仍需在本站音色工坊上传，MiniMax 格式兼容服务本身没有 MiniMax 原生 voice cloning 或文件上传接口。

当前实现的接口子集如下：

- POST /v1/t2a_v2：JSON 字段 model、text、voice_setting、audio_setting、language_boost。model 必须是服务端允许的 MiniMax TTS 模型，建议使用账户模型列表中可用的值，例如 speech-2.8-hd。
- voice_setting 支持 voice_id、speed（0.5–2）、pitch（整数 -12–12）、vol（0.01–10）。
- audio_setting 仅支持 MP3，可选 sample_rate、bitrate、channel（1 或 2）和 force_cbr。请求体上限 1 MiB，生成音频上限 32 MiB；非 MP3、output_format=url 等当前会被拒绝。
- 默认输出 JSON 中的 data.audio 为 MP3 十六进制内容，需要解码后保存成音频。stream=true 只返回一条包含完整结果的 SSE 事件；它不是实时分块流。
- GET /v1/get_voice 可筛选 MiniMax 系统音色。该子集没有实现 MiniMax 的 GET /v1/models、直接 MiniMax Key、/v1/voice_clone 或 /v1/t2a_async_v2。

如果要把返回值保存成 sample.mp3，可将 data.audio 解码为二进制 MP3；它不是可直接保存的原始 MP3 response body。网页播放和文件格式转换也受当前兼容层功能范围限制。

## 9. Voice Tools 用户任务

部署并启用本轮候选模块后，普通用户登录打开 Voice Tools → My Tasks，可创建五种属于自己账户的异步任务：Long TTS、Dialogue、Speech to text、Voice Changer 和 AI Dubbing。任务列表、详情、附件、重试和删除都按 New API 用户归属检查；供应商上游任务 ID 不作为跨用户访问凭据。

| 功能 | 输入和结果 |
|---|---|
| Long TTS | 输入文本，选择已启用模型和音色；任务完成后试听或下载 MP3，可选 SRT |
| Dialogue | 多说话人脚本，每位说话人选择自己的 provider、模型、音色和语言；任务输出合成音频，可选 SRT |
| Speech to text | 上传音频并设置语言；输出 transcript JSON，可选 SRT、TXT、HTML 或 segmented JSON |
| Voice Changer | 上传音频并选择 ElevenLabs 目标音色；输出变声音频 |
| AI Dubbing | 上传音频/视频，选择源语言、目标语言、provider 和音色；输出配音文件及可用字幕 |

对开发者而言，已登录网页调用用户任务的创建路由为 POST /pg/vibi/v1/voice-jobs/{tts|dialogue|stt|changer|dubbing}；查询使用 GET /api/user/voice-jobs/history 和 GET /api/user/voice-jobs/history/{task_id}，下载附件走 GET /api/task/{task_id}/artifacts，删除走 DELETE /api/user/voice-jobs/{task_id}。这些网页调用依赖登录 session 与同源保护，不要把浏览器 session cookie 当作 API Key 分享。

TTS、Dialogue、Voice Changer 和 Dubbing 可以重试已明确结束的任务；STT 没有重试端点，需重新提交。处理中、供应商结果未知或结算尚未核对的任务不能安全重试。只有完成或失败的任务可删除；删除供应商任务失败时会保留本地记录及账单状态。

任务提交前，New API 按账户可用模型、站内价格和安全预算预留 quota；完成后按 provider 报告的实际 usage 对账。Vibi 的 credits_deducted 是供应商用量，不等于用户支付的 New API quota。预估费率或 STT 每秒预算没有配置时，对应任务会显示不可用，不会在没有预算的情况下先向上游提交付费请求。

### 用户任务限制与字幕

- 站内文件上传上限为 64 MiB。Voice Changer 限制为 50 MiB、300 秒；AI Dubbing 限制为 64 MiB、9000 秒，并接受 MP3/WAV/AAC/M4A/MP4/MOV。Dubbing 源文件保留 24 小时；过期后需要重新上传才能再次处理或重试。
- TTS 文本上限按模型不同为 5,000–40,000 字符；实际值以已选模型的 Voice Tools 校验为准。
- TTS 的 export_transcript 会在基础预算上增加约 15%。Dialogue 当前不接受 export_transcript。
- STT 的 language_code 必填。请求额外格式需要 diarize=true 且 timestamps_granularity 为 word 或 character。用户任务目前支持 SRT、TXT、HTML、segmented JSON；PDF/DOCX 不在用户可用格式内。标准 transcript JSON 仍可在任务详情中查看。
