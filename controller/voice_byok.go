package controller

import (
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

// Bring-your-own-key voice generation. The key belongs to the caller: the
// browser keeps it and sends it on every request, this server forwards it once
// and never stores or logs it. Nothing here spends site credits, and the audio
// is streamed straight back instead of being saved.
const (
	byokKeyHeader        = "X-ElevenLabs-Key"
	byokMaxBodyBytes     = 256 << 10
	byokMaxTextRunes     = 5000
	byokMaxDialogueRunes = 2000
	byokMaxVoicesJSON    = 1 << 20
)

// A variable so tests can point it at a local server.
var byokAPIBase = "https://api.elevenlabs.io"

var (
	byokVoiceIDPattern = regexp.MustCompile(`^[A-Za-z0-9]{8,64}$`)
	byokModelPattern   = regexp.MustCompile(`^[a-z0-9_]{4,64}$`)
)

var byokClient = &http.Client{
	Timeout: 120 * time.Second,
	// Never forward the caller's key to a redirect target.
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// byokAPIKey reads the caller's key. It is only ever used as an upstream
// header; errors must not repeat it.
func byokAPIKey(c *gin.Context) (string, bool) {
	key := strings.TrimSpace(c.GetHeader(byokKeyHeader))
	if len(key) < 20 || len(key) > 200 || strings.ContainsAny(key, " \t\r\n") {
		common.ApiErrorMsg(c, "请先填写有效的 ElevenLabs API Key")
		return "", false
	}
	return key, true
}

func byokRequest(c *gin.Context, method, path string, body io.Reader, key, contentType string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(c.Request.Context(), method, byokAPIBase+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("xi-api-key", key)
	req.Header.Set("Accept", "application/json")
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	return byokClient.Do(req)
}

// GetBYOKAccount reports the caller's own quota so the page can show how much
// of their ElevenLabs allowance is left.
func GetBYOKAccount(c *gin.Context) {
	key, ok := byokAPIKey(c)
	if !ok {
		return
	}
	resp, err := byokRequest(c, http.MethodGet, "/v1/user", nil, key, "")
	if err != nil {
		common.ApiErrorMsg(c, "连接 ElevenLabs 失败，请检查网络后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	payload, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		common.ApiErrorMsg(c, byokUpstreamMessage(resp.StatusCode, payload))
		return
	}
	var user struct {
		Subscription struct {
			CharacterCount int    `json:"character_count"`
			CharacterLimit int    `json:"character_limit"`
			Tier           string `json:"tier"`
		} `json:"subscription"`
	}
	if err := common.Unmarshal(payload, &user); err != nil {
		common.ApiErrorMsg(c, "ElevenLabs 返回了无法识别的数据，请稍后再试")
		return
	}
	common.ApiSuccess(c, gin.H{
		"character_count": user.Subscription.CharacterCount,
		"character_limit": user.Subscription.CharacterLimit,
		"tier":            user.Subscription.Tier,
	})
}

// ListBYOKVoices lists the voices that belong to the caller's account.
func ListBYOKVoices(c *gin.Context) {
	key, ok := byokAPIKey(c)
	if !ok {
		return
	}
	resp, err := byokRequest(c, http.MethodGet, "/v1/voices", nil, key, "")
	if err != nil {
		common.ApiErrorMsg(c, "连接 ElevenLabs 失败，请检查网络后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	payload, _ := io.ReadAll(io.LimitReader(resp.Body, byokMaxVoicesJSON))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		common.ApiErrorMsg(c, byokUpstreamMessage(resp.StatusCode, payload))
		return
	}
	var library struct {
		Voices []struct {
			VoiceID    string         `json:"voice_id"`
			Name       string         `json:"name"`
			Category   string         `json:"category"`
			Labels     map[string]any `json:"labels"`
			PreviewURL string         `json:"preview_url"`
		} `json:"voices"`
	}
	if err := common.Unmarshal(payload, &library); err != nil {
		common.ApiErrorMsg(c, "ElevenLabs 返回了无法识别的数据，请刷新页面再试")
		return
	}
	voices := make([]gin.H, 0, len(library.Voices))
	for _, voice := range library.Voices {
		if !byokVoiceIDPattern.MatchString(voice.VoiceID) {
			continue
		}
		voices = append(voices, gin.H{
			"voice_id":    voice.VoiceID,
			"name":        voice.Name,
			"category":    voice.Category,
			"labels":      voice.Labels,
			"preview_url": voice.PreviewURL,
		})
	}
	common.ApiSuccess(c, gin.H{"voices": voices})
}

// CreateBYOKSpeech synthesizes one utterance with the caller's key and streams
// the audio back. The response is never cached and never written to disk.
func CreateBYOKSpeech(c *gin.Context) {
	key, ok := byokAPIKey(c)
	if !ok {
		return
	}
	voiceID := strings.TrimSpace(c.Param("voice_id"))
	if !byokVoiceIDPattern.MatchString(voiceID) {
		common.ApiErrorMsg(c, "这个音色不存在或格式不对，请刷新音色列表重新选")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, byokMaxBodyBytes)
	var input struct {
		Text          string         `json:"text"`
		ModelID       string         `json:"model_id"`
		VoiceSettings map[string]any `json:"voice_settings"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		common.ApiErrorMsg(c, "请求内容不完整，请重新填写后再试")
		return
	}
	input.Text = strings.TrimSpace(input.Text)
	if input.Text == "" {
		common.ApiErrorMsg(c, "请先输入要朗读的文字")
		return
	}
	if utf8.RuneCountInString(input.Text) > byokMaxTextRunes {
		common.ApiErrorMsg(c, "这段文字太长了，请控制在 5000 字以内，或拆成几段再生成")
		return
	}
	if !byokModelPattern.MatchString(input.ModelID) {
		common.ApiErrorMsg(c, "请选择一个语音模型")
		return
	}
	body := gin.H{"text": input.Text, "model_id": input.ModelID}
	if len(input.VoiceSettings) > 0 {
		body["voice_settings"] = input.VoiceSettings
	}
	encoded, err := common.Marshal(body)
	if err != nil {
		common.ApiErrorMsg(c, "请求内容无法发送，请刷新页面后再试")
		return
	}
	path := "/v1/text-to-speech/" + voiceID + "?output_format=mp3_44100_128"
	resp, err := byokRequest(c, http.MethodPost, path, strings.NewReader(string(encoded)), key, "application/json")
	if err != nil {
		common.ApiErrorMsg(c, "连接 ElevenLabs 失败，请检查网络后再试")
		return
	}
	byokStreamAudio(c, resp)
}

// byokStreamAudio relays an upstream audio response without buffering it. The
// caller owns the request context, so a disconnected browser stops the copy.
func byokStreamAudio(c *gin.Context, resp *http.Response) {
	defer service.CloseResponseBodyGracefully(resp)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		payload, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		common.ApiErrorMsg(c, byokUpstreamMessage(resp.StatusCode, payload))
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" || strings.Contains(contentType, "application/json") {
		contentType = "audio/mpeg"
	}
	c.Header("Content-Type", contentType)
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	if length := resp.Header.Get("Content-Length"); length != "" {
		c.Header("Content-Length", length)
	}
	c.Status(http.StatusOK)
	// The upstream body is closed by the deferred call above.
	_, _ = io.Copy(c.Writer, resp.Body)
}

// CreateBYOKDialogue renders a whole conversation in one request. ElevenLabs
// caps this endpoint at ten distinct voices and about 2000 characters, so the
// input is validated before it reaches the upstream.
func CreateBYOKDialogue(c *gin.Context) {
	key, ok := byokAPIKey(c)
	if !ok {
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, byokMaxBodyBytes)
	var input struct {
		Inputs []struct {
			Text    string `json:"text"`
			VoiceID string `json:"voice_id"`
		} `json:"inputs"`
		ModelID string `json:"model_id"`
	}
	if err := c.ShouldBindJSON(&input); err != nil {
		common.ApiErrorMsg(c, "请求内容不完整，请刷新页面后再试")
		return
	}
	if len(input.Inputs) == 0 {
		common.ApiErrorMsg(c, "请先写至少一句台词")
		return
	}
	if len(input.Inputs) > 64 {
		common.ApiErrorMsg(c, "台词太多了，请拆成几段再生成")
		return
	}
	modelID := strings.TrimSpace(input.ModelID)
	if modelID == "" {
		modelID = "eleven_v3"
	}
	if !byokModelPattern.MatchString(modelID) {
		common.ApiErrorMsg(c, "请选择一个语音模型")
		return
	}
	voices := make(map[string]bool, len(input.Inputs))
	inputs := make([]gin.H, 0, len(input.Inputs))
	total := 0
	for _, turn := range input.Inputs {
		text := strings.TrimSpace(turn.Text)
		if text == "" {
			common.ApiErrorMsg(c, "有一段台词是空的，请补齐后再生成")
			return
		}
		if !byokVoiceIDPattern.MatchString(turn.VoiceID) {
			common.ApiErrorMsg(c, "有角色的音色还没有选好，请刷新页面后重新选")
			return
		}
		voices[turn.VoiceID] = true
		total += utf8.RuneCountInString(text)
		inputs = append(inputs, gin.H{"text": text, "voice_id": turn.VoiceID})
	}
	if len(voices) > 10 {
		common.ApiErrorMsg(c, "一段对白最多用 10 个不同的音色，请合并一下角色")
		return
	}
	if total > byokMaxDialogueRunes {
		common.ApiErrorMsg(c, "这段对白总字数超过 2000 字，请拆成两段再生成")
		return
	}
	encoded, err := common.Marshal(gin.H{"inputs": inputs, "model_id": modelID})
	if err != nil {
		common.ApiErrorMsg(c, "请求内容无法发送，请刷新页面后再试")
		return
	}
	resp, err := byokRequest(
		c,
		http.MethodPost,
		"/v1/text-to-dialogue?output_format=mp3_44100_128",
		strings.NewReader(string(encoded)),
		key,
		"application/json",
	)
	if err != nil {
		common.ApiErrorMsg(c, "连接 ElevenLabs 失败，请检查网络后再试")
		return
	}
	byokStreamAudio(c, resp)
}

// byokUpstreamMessage turns ElevenLabs' developer-facing errors into the next
// step a site user can take. The payload is never echoed: it can be long, and
// this path must not risk repeating anything sensitive.
func byokUpstreamMessage(status int, payload []byte) string {
	switch status {
	case http.StatusUnauthorized:
		return "这个 API Key 无效或已被撤销，请到 ElevenLabs 后台重新复制一个"
	case http.StatusPaymentRequired:
		return "你的 ElevenLabs 账号额度不足，请到官网查看套餐或补充额度"
	case http.StatusForbidden:
		return "这个 API Key 没有语音合成的权限，请检查 Key 的权限设置"
	case http.StatusTooManyRequests:
		return "请求太频繁了，请等一会儿再试"
	}
	if status >= 500 {
		return "ElevenLabs 暂时不可用，请稍后再试"
	}
	text := strings.ToLower(string(payload))
	switch {
	case strings.Contains(text, "voice not found"), strings.Contains(text, "voice_not_found"):
		return "这个音色在你的 ElevenLabs 账号里找不到，请刷新音色列表重新选"
	case strings.Contains(text, "model") && (strings.Contains(text, "not found") || strings.Contains(text, "support") || strings.Contains(text, "invalid") || strings.Contains(text, "not available")):
		return "这个语音模型你的账号暂时用不了，请换一个模型"
	case strings.Contains(text, "text") && (strings.Contains(text, "long") || strings.Contains(text, "length")):
		return "这段文字太长了，请拆成两段再生成"
	}
	return "ElevenLabs 拒绝了这次请求，请检查音色和模型后再试"
}

// ---- realtime speech-to-text (Scribe Live) ----
//
// The realtime endpoint is a plain frame relay between the browser microphone
// session and the caller's own ElevenLabs socket: transcripts flow back the
// way they came in, nothing is cached, billed or stored here, and the upstream
// error events are passed through so the page can show them verbatim.

const (
	byokKeySubprotocolPrefix = "elevenlabs-key."
	// 16 kHz mono PCM is what the browser capture produces and what the
	// upstream declares through audio_format.
	byokRealtimeAudioFormat = "pcm_16000"
	// Audio chunks ride one JSON text frame each; a generous cap only guards
	// against runaway clients.
	byokRealtimeMaxFrame = 1 << 20
)

var (
	byokLanguagePattern    = regexp.MustCompile(`^[a-z]{2,3}$`)
	byokRealtimeModelIDs   = map[string]bool{"scribe_v3_live": true, "scribe_v2_realtime": true}
	byokRealtimeCommitMode = map[string]bool{"manual": true, "vad": true, "turn_prediction": true}
)

// byokKeyFromSubprotocol reads the caller's key from the WebSocket handshake.
// Browser clients cannot set custom headers on a WebSocket, so the key rides
// the Sec-WebSocket-Protocol header instead of the URL, which access logs tend
// to record. Errors must not repeat the key.
func byokKeyFromSubprotocol(c *gin.Context) (string, bool) {
	for _, protocol := range websocket.Subprotocols(c.Request) {
		if !strings.HasPrefix(protocol, byokKeySubprotocolPrefix) {
			continue
		}
		key := strings.TrimPrefix(protocol, byokKeySubprotocolPrefix)
		if len(key) >= 20 && len(key) <= 200 && !strings.ContainsAny(key, " \t\r\n") {
			return key, true
		}
		return "", false
	}
	return "", false
}

// byokRealtimeQuery forwards a whitelisted set of transcription options and
// pins the wire format the browser capture produces.
func byokRealtimeQuery(c *gin.Context) (string, bool) {
	query := url.Values{}
	model := strings.TrimSpace(c.Query("model_id"))
	if model == "" {
		model = "scribe_v3_live"
	}
	if !byokRealtimeModelIDs[model] {
		common.ApiErrorMsg(c, "不支持的实时转写模型")
		return "", false
	}
	query.Set("model_id", model)
	query.Set("audio_format", byokRealtimeAudioFormat)
	if language := strings.TrimSpace(c.Query("language_code")); language != "" {
		if !byokLanguagePattern.MatchString(language) {
			common.ApiErrorMsg(c, "language_code 必须是 ISO-639-1 或 ISO-639-3 代码")
			return "", false
		}
		query.Set("language_code", language)
	}
	if strategy := strings.TrimSpace(c.Query("commit_strategy")); strategy != "" {
		if !byokRealtimeCommitMode[strategy] {
			common.ApiErrorMsg(c, "不支持的 commit_strategy")
			return "", false
		}
		query.Set("commit_strategy", strategy)
	}
	keyterms := c.QueryArray("keyterms")
	if len(keyterms) > 10 {
		common.ApiErrorMsg(c, "keyterms 不能超过 10 个")
		return "", false
	}
	for _, term := range keyterms {
		term = strings.TrimSpace(term)
		if term == "" || len(term) > 50 {
			common.ApiErrorMsg(c, "keyterms 每个词不能超过 50 个字符")
			return "", false
		}
		query.Add("keyterms", term)
	}
	for _, name := range []string{"diarize", "include_timestamps", "no_verbatim"} {
		if value := c.Query(name); value != "" {
			if value != "true" && value != "false" {
				common.ApiErrorMsg(c, "布尔参数只能是 true 或 false")
				return "", false
			}
			query.Set(name, value)
		}
	}
	return query.Encode(), true
}

// byokRealtimeURL converts the configured API base into the realtime socket
// address; tests point byokAPIBase at a local plain-HTTP server.
func byokRealtimeURL(query string) string {
	base := strings.TrimSuffix(byokAPIBase, "/")
	if strings.HasPrefix(base, "https://") {
		base = "wss://" + strings.TrimPrefix(base, "https://")
	} else if strings.HasPrefix(base, "http://") {
		base = "ws://" + strings.TrimPrefix(base, "http://")
	}
	return base + "/v1/speech-to-text/realtime?" + query
}

// CreateBYOKRealtimeTranscription relays a browser microphone session to the
// caller's own ElevenLabs realtime speech-to-text socket. The key travels the
// subprotocol header once; this process only shuttles frames between the two
// sockets and never stores or logs one.
func CreateBYOKRealtimeTranscription(c *gin.Context) {
	key, ok := byokKeyFromSubprotocol(c)
	if !ok {
		common.ApiErrorMsg(c, "实时转写需要先连接一个有效的 ElevenLabs API Key")
		return
	}
	query, ok := byokRealtimeQuery(c)
	if !ok {
		return
	}
	header := http.Header{}
	header.Set("xi-api-key", key)
	dialer := websocket.Dialer{
		HandshakeTimeout: 10 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
	}
	target, _, err := dialer.Dial(byokRealtimeURL(query), header)
	if err != nil {
		// The dial failure text can carry handshake details but never the key
		// itself (it was only ever a request header here).
		common.ApiErrorMsg(c, "连接 ElevenLabs 实时转写失败，请检查网络后再试")
		return
	}
	client, upgradeErr := upgrader.Upgrade(c.Writer, c.Request, nil)
	if upgradeErr != nil {
		// The upgrader already wrote its HTTP error response.
		target.Close()
		return
	}
	var clientMu, targetMu sync.Mutex
	var shutdownOnce sync.Once
	shutdown := func() {
		shutdownOnce.Do(func() {
			deadline := time.Now().Add(time.Second)
			_ = client.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
				deadline,
			)
			_ = target.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
				deadline,
			)
			_ = client.Close()
			_ = target.Close()
		})
	}
	defer shutdown()
	// One socket going down must unblock the reader parked on the other, so
	// every pump exit tears both sockets down.
	var pumps sync.WaitGroup
	pumps.Add(2)
	pump := func(read *websocket.Conn, write *websocket.Conn, writeMu *sync.Mutex) {
		defer pumps.Done()
		read.SetReadLimit(byokRealtimeMaxFrame)
		for {
			messageType, data, err := read.ReadMessage()
			if err != nil {
				shutdown()
				return
			}
			writeMu.Lock()
			writeErr := write.WriteMessage(messageType, data)
			writeMu.Unlock()
			if writeErr != nil {
				shutdown()
				return
			}
		}
	}
	go pump(client, target, &targetMu)
	go pump(target, client, &clientMu)
	pumps.Wait()
}
