package controller

import (
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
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
