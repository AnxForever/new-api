package controller

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// The official account's generative audio endpoints (sound effects, music and
// Voice Design) are account-scoped like the other advanced voice tools: they
// spend the shared account's credits and create voices that only that account
// owns. They therefore live under the admin-only voice-tools group until the
// site has per-request pricing and per-user ownership for them.
const (
	maxOfficialVoiceJSON  = 1 << 20
	maxOfficialVoiceAudio = 64 << 20
)

// Music can take minutes on the upstream side, so this client is deliberately
// more patient than the normal voice-tool proxy.
var officialVoiceClient = &http.Client{
	Timeout: 12 * time.Minute,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func readOfficialVoiceJSON(c *gin.Context, dst any) error {
	if c.Request.Body == nil {
		return errors.New("请求体不能为空")
	}
	decoder := json.NewDecoder(io.LimitReader(c.Request.Body, maxOfficialVoiceJSON))
	if err := decoder.Decode(dst); err != nil {
		return errors.New("请求参数格式不正确")
	}
	return nil
}

func officialVoiceRequest(c *gin.Context, method string, path string, payload any, accept string) (int, string, []byte, error) {
	channel, err := voiceToolChannel(c)
	if err != nil {
		return 0, "", nil, err
	}
	keys := channel.GetKeys()
	if len(keys) == 0 {
		return 0, "", nil, errors.New("语音渠道没有可用的密钥")
	}
	var body io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return 0, "", nil, err
		}
		body = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(
		c.Request.Context(),
		method,
		strings.TrimRight(channel.GetBaseURL(), "/")+path,
		body,
	)
	if err != nil {
		return 0, "", nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", accept)
	req.Header.Set("Authorization", "Bearer "+keys[0])
	resp, err := officialVoiceClient.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	defer service.CloseResponseBodyGracefully(resp)
	payloadBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceAudio))
	if err != nil {
		return resp.StatusCode, "", nil, err
	}
	return resp.StatusCode, resp.Header.Get("Content-Type"), payloadBytes, nil
}

func proxyOfficialVoiceJSON(c *gin.Context, path string, payload any) {
	status, _, body, err := officialVoiceRequest(c, http.MethodPost, path, payload, "application/json")
	if err != nil {
		common.ApiErrorMsg(c, "官方语音服务请求失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, body)
}

func proxyOfficialVoiceAudio(c *gin.Context, path string, payload any) {
	status, contentType, body, err := officialVoiceRequest(c, http.MethodPost, path, payload, "audio/mpeg")
	if err != nil {
		common.ApiErrorMsg(c, "官方语音服务请求失败: "+err.Error())
		return
	}
	if status < http.StatusOK || status >= http.StatusMultipleChoices {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, body))
		return
	}
	if !strings.HasPrefix(contentType, "audio/") {
		contentType = "audio/mpeg"
	}
	c.Data(status, contentType, body)
}

// proxyOfficialVoiceUpload forwards a multipart upload (an audio clip, a script)
// to the official account. Isolation regularly takes over a hundred seconds on a
// ten-second clip, so it uses the patient client the generative endpoints use
// rather than the voice-tool transfer client. The response follows the upstream
// Content-Type: audio for isolation, JSON for alignment.
func proxyOfficialVoiceUpload(c *gin.Context, path string) {
	contentType := c.GetHeader("Content-Type")
	if !strings.HasPrefix(contentType, "multipart/form-data") {
		common.ApiErrorMsg(c, "需要 multipart/form-data 上传")
		return
	}
	if c.Request.ContentLength > maxVoiceToolUpload {
		common.ApiErrorMsg(c, "上传文件过大")
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	keys := channel.GetKeys()
	if len(keys) == 0 {
		common.ApiErrorMsg(c, "语音渠道没有可用的密钥")
		return
	}
	// Cap the body even when the client uses chunked transfer and sends no
	// Content-Length.
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxVoiceToolUpload)
	req, err := http.NewRequestWithContext(
		c.Request.Context(),
		http.MethodPost,
		strings.TrimRight(channel.GetBaseURL(), "/")+path,
		body,
	)
	if err != nil {
		common.ApiErrorMsg(c, "请求上游失败")
		return
	}
	req.ContentLength = c.Request.ContentLength
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Accept", "audio/mpeg, application/json")
	req.Header.Set("Authorization", "Bearer "+keys[0])
	resp, err := officialVoiceClient.Do(req)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			common.ApiErrorMsg(c, "上传文件过大")
			return
		}
		common.ApiErrorMsg(c, "上传上游失败: "+err.Error())
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	payload, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceAudio+1))
	if err != nil {
		common.ApiErrorMsg(c, "读取上游响应失败")
		return
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		common.ApiErrorMsg(c, upstreamVoiceMessage(resp.StatusCode, payload))
		return
	}
	if strings.HasPrefix(resp.Header.Get("Content-Type"), "audio/") {
		c.Data(resp.StatusCode, resp.Header.Get("Content-Type"), payload)
		return
	}
	writeVoiceToolJSON(c, resp.StatusCode, payload)
}

// CreateOfficialAudioIsolation strips background noise and music from a clip.
// The upstream rejects anything shorter than ~4.6 seconds.
func CreateOfficialAudioIsolation(c *gin.Context) {
	proxyOfficialVoiceUpload(c, "/v1/audio-isolation")
}

// CreateOfficialForcedAlignment returns per-character timings for a clip and
// its script, which is what a subtitle or karaoke view needs.
func CreateOfficialForcedAlignment(c *gin.Context) {
	proxyOfficialVoiceUpload(c, "/v1/forced-alignment")
}

// CreateOfficialWatermarkCheck reports whether a clip carries the ElevenLabs
// watermark and, when it matches a known generation, the product/model details
// behind it. The upstream check is in beta and free; the shared account key
// only needs the watermark permission.
func CreateOfficialWatermarkCheck(c *gin.Context) {
	proxyOfficialVoiceUpload(c, "/v1/content-provenance/watermark")
}

// GetOfficialAudioEffectsCatalog lists the filter presets, reverb spaces and
// background noises that the audio_effects TTS spec can reference. The adapter
// caches the document; this proxy stays a plain pass-through for the studio.
func GetOfficialAudioEffectsCatalog(c *gin.Context) {
	status, _, body, err := officialVoiceRequest(
		c, http.MethodGet, "/v1/audio-effects/catalog", nil, "application/json",
	)
	if err != nil {
		common.ApiErrorMsg(c, "官方语音服务请求失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, body)
}

type officialRealtimeTokenRequest struct {
	MaxSessionDurationSeconds *int `json:"max_session_duration_seconds"`
}

// CreateOfficialRealtimeToken mints a single-use token for a browser-side
// realtime transcription session on the shared official account. The token is
// consumed by one WebSocket handshake and lives 15 minutes, so no long-lived
// key ever reaches the browser; the adapter runs its credit gate before the
// mint and caps the session duration.
func CreateOfficialRealtimeToken(c *gin.Context) {
	var req officialRealtimeTokenRequest
	if err := readOfficialVoiceJSON(c, &req); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	payload := map[string]any{}
	if req.MaxSessionDurationSeconds != nil {
		payload["max_session_duration_seconds"] = *req.MaxSessionDurationSeconds
	}
	proxyOfficialVoiceJSON(c, "/v1/realtime-stt-token", payload)
}

type officialSoundEffectRequest struct {
	Text            string   `json:"text"`
	DurationSeconds *float64 `json:"duration_seconds"`
	PromptInfluence *float64 `json:"prompt_influence"`
	Loop            bool     `json:"loop"`
}

// CreateOfficialSoundEffect generates a short sound effect on the official account.
func CreateOfficialSoundEffect(c *gin.Context) {
	var req officialSoundEffectRequest
	if err := readOfficialVoiceJSON(c, &req); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		common.ApiErrorMsg(c, "请填写音效描述")
		return
	}
	if len([]rune(text)) > 1000 {
		common.ApiErrorMsg(c, "音效描述不能超过 1000 个字符")
		return
	}
	payload := map[string]any{"text": text}
	if req.DurationSeconds != nil {
		if *req.DurationSeconds < 0.5 || *req.DurationSeconds > 30 {
			common.ApiErrorMsg(c, "音效时长必须在 0.5 到 30 秒之间")
			return
		}
		payload["duration_seconds"] = *req.DurationSeconds
	}
	if req.PromptInfluence != nil {
		if *req.PromptInfluence < 0 || *req.PromptInfluence > 1 {
			common.ApiErrorMsg(c, "提示词影响力必须在 0 到 1 之间")
			return
		}
		payload["prompt_influence"] = *req.PromptInfluence
	}
	if req.Loop {
		payload["loop"] = true
	}
	proxyOfficialVoiceAudio(c, "/v1/sound-generation", payload)
}

type officialMusicRequest struct {
	Prompt            string          `json:"prompt"`
	MusicLengthMS     int             `json:"music_length_ms"`
	ForceInstrumental bool            `json:"force_instrumental"`
	ModelID           string          `json:"model_id"`
	CompositionPlan   json.RawMessage `json:"composition_plan"`
	Seed              *int            `json:"seed"`
	FinetuneID        string          `json:"finetune_id"`
	// The optional upstream switches use pointers so an absent field is left
	// out of the upstream body, while an explicit false still reaches it.
	RespectSectionsDurations *bool `json:"respect_sections_durations"`
	StoreForInpainting       *bool `json:"store_for_inpainting"`
	SignWithC2PA             *bool `json:"sign_with_c2pa"`
	WithTimestamps           *bool `json:"with_timestamps"`
}

// CreateOfficialMusic generates a music track on the official account.
func CreateOfficialMusic(c *gin.Context) {
	var req officialMusicRequest
	if err := readOfficialVoiceJSON(c, &req); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		common.ApiErrorMsg(c, "请填写音乐描述")
		return
	}
	if len([]rune(prompt)) > 2000 {
		common.ApiErrorMsg(c, "音乐描述不能超过 2000 个字符")
		return
	}
	length := req.MusicLengthMS
	if length == 0 {
		length = 30000
	}
	// The adapter caps music at two minutes to keep one request from burning a
	// large share of the shared official budget.
	if length < 3000 || length > 120000 {
		common.ApiErrorMsg(c, "音乐时长必须在 3 秒到 2 分钟之间")
		return
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		// music_v1 is removed on 2027-01-31 and v2_5 also takes a prompt.
		modelID = "music_v2_5"
	}
	if modelID != "music_v1" && modelID != "music_v2" && modelID != "music_v2_5" {
		common.ApiErrorMsg(c, "当前账户只开放 music_v2_5（music_v1 将于 2027 年 1 月下线）")
		return
	}
	payload := map[string]any{
		"prompt":             prompt,
		"music_length_ms":    length,
		"model_id":           modelID,
		"force_instrumental": req.ForceInstrumental,
	}
	proxyOfficialVoiceAudio(c, "/v1/music", payload)
}

type officialVoiceDesignRequest struct {
	VoiceDescription string   `json:"voice_description"`
	Text             string   `json:"text"`
	GuidanceScale    *float64 `json:"guidance_scale"`
	ShouldEnhance    bool     `json:"should_enhance"`
	Loudness         *float64 `json:"loudness"`
	Seed             *int     `json:"seed"`
}

// CreateOfficialVoiceDesignPreviews asks the official Voice Design API for
// three previews built from a natural-language description.
func CreateOfficialVoiceDesignPreviews(c *gin.Context) {
	var req officialVoiceDesignRequest
	if err := readOfficialVoiceJSON(c, &req); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	description := strings.TrimSpace(req.VoiceDescription)
	if len([]rune(description)) < 20 {
		common.ApiErrorMsg(c, "音色描述至少需要 20 个字符")
		return
	}
	if len([]rune(description)) > 1000 {
		common.ApiErrorMsg(c, "音色描述不能超过 1000 个字符")
		return
	}
	payload := map[string]any{
		"voice_description": description,
		"should_enhance":    req.ShouldEnhance,
	}
	if text := strings.TrimSpace(req.Text); text != "" {
		// The official preview endpoint rejects short samples outright.
		if len([]rune(text)) < 100 {
			common.ApiErrorMsg(c, "试听文本至少需要 100 个字符")
			return
		}
		if len([]rune(text)) > 1000 {
			common.ApiErrorMsg(c, "试听文本不能超过 1000 个字符")
			return
		}
		payload["text"] = text
	}
	if req.GuidanceScale != nil {
		if *req.GuidanceScale < 0 || *req.GuidanceScale > 100 {
			common.ApiErrorMsg(c, "引导强度必须在 0 到 100 之间")
			return
		}
		payload["guidance_scale"] = *req.GuidanceScale
	}
	if req.Loudness != nil {
		payload["loudness"] = *req.Loudness
	}
	if req.Seed != nil {
		payload["seed"] = *req.Seed
	}
	proxyOfficialVoiceJSON(c, "/v1/text-to-voice/design", payload)
}

type officialVoiceCreateRequest struct {
	VoiceName        string `json:"voice_name"`
	VoiceDescription string `json:"voice_description"`
	GeneratedVoiceID string `json:"generated_voice_id"`
}

// CreateOfficialVoiceFromDesign saves one of the generated previews as a
// permanent voice on the official account, making it available to the library.
func CreateOfficialVoiceFromDesign(c *gin.Context) {
	var req officialVoiceCreateRequest
	if err := readOfficialVoiceJSON(c, &req); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	name := strings.TrimSpace(req.VoiceName)
	if name == "" || len([]rune(name)) > 100 {
		common.ApiErrorMsg(c, "音色名称不能为空，且不能超过 100 个字符")
		return
	}
	description := strings.TrimSpace(req.VoiceDescription)
	if len([]rune(description)) < 20 || len([]rune(description)) > 1000 {
		common.ApiErrorMsg(c, "音色描述需要在 20 到 1000 个字符之间")
		return
	}
	generated := strings.TrimSpace(req.GeneratedVoiceID)
	if generated == "" || len(generated) > 200 {
		common.ApiErrorMsg(c, "预览音色 ID 不正确")
		return
	}
	payload := map[string]any{
		"voice_name":         name,
		"voice_description":  description,
		"generated_voice_id": generated,
	}
	proxyOfficialVoiceJSON(c, "/v1/text-to-voice", payload)
}

// officialVoiceIdPattern is the adapter's own VOICE_ID_RE: the id is quoted
// into an upstream URL, so the host refuses to forward anything else.
var officialVoiceIdPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$`)

// GetOfficialVoiceMirrors lists the voices only one pooled account can speak,
// the credits each account has left, and the copies already made. Reading
// spends nothing; a copy spends one voice slot and makes the voice follow the
// balance instead of staying pinned to one account.
func GetOfficialVoiceMirrors(c *gin.Context) {
	status, _, body, err := officialVoiceRequest(
		c, http.MethodGet, "/v1/official-voices/mirrors", nil, "application/json",
	)
	if err != nil {
		common.ApiErrorMsg(c, "官方语音服务请求失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, body)
}

// CreateOfficialVoiceMirror re-creates one exclusive voice on the other
// account under a new upstream id. The site id does not change: the adapter
// maps it to the id each account answers to.
func CreateOfficialVoiceMirror(c *gin.Context) {
	var req struct {
		VoiceId string `json:"voice_id"`
	}
	if err := readOfficialVoiceJSON(c, &req); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	voiceId := strings.TrimSpace(req.VoiceId)
	if !officialVoiceIdPattern.MatchString(voiceId) {
		common.ApiErrorMsg(c, "音色 ID 不正确")
		return
	}
	proxyOfficialVoiceJSON(c, "/v1/official-voices/mirrors", map[string]any{"voice_id": voiceId})
}

// RemoveOfficialVoiceMirror deletes every copy of a voice, leaving the
// original on the account that always held it.
func RemoveOfficialVoiceMirror(c *gin.Context) {
	voiceId := strings.TrimSpace(c.Param("voiceId"))
	if !officialVoiceIdPattern.MatchString(voiceId) {
		common.ApiErrorMsg(c, "音色 ID 不正确")
		return
	}
	proxyOfficialVoiceJSON(c, "/v1/official-voices/mirrors/remove", map[string]any{"voice_id": voiceId})
}
