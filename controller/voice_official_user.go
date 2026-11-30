package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

const (
	modelAudioIsolation = "eleven-audio-isolation"
	modelSoundEffect    = "eleven-sound-generation"
	modelMusic          = "eleven-music"
	modelStemSeparation = "eleven-stem-separation"

	maxUserVoiceIsolationBytes = 20 << 20
	maxUserStemSeparationBytes = 64 << 20
	minStemSeparationSeconds   = 1.0
	maxStemSeparationSeconds   = 600.0
	minIsolationSeconds        = 4.6
	maxIsolationSeconds        = 300.0
	defaultAutoSFXSeconds      = 5.0
	minSFXSeconds              = 0.5
	maxSFXSeconds              = 30.0
	maxSFXPromptRunes          = 1000
	// The upstream music endpoint accepts 3 s to 10 min per track. Pre-consume
	// freezes the requested length's quota before the upstream call, so a
	// longer track still cannot spend more than the caller reserved.
	defaultMusicLengthMS = 30000
	minMusicLengthMS     = 3000
	maxMusicLengthMS     = 600000
	maxMusicPromptRunes  = 2000

	// A composition plan commits to a per-section duration upstream, so the
	// billable length of a plan request is the sum of its section durations.
	maxMusicPlanSections = 100
	minMusicSectionLenMS = 3000
	maxMusicSectionLenMS = 120000
)

// CreateUserAudioIsolation bills dashboard users for ElevenLabs Audio
// Isolation by validated media duration and refunds pre-consumed quota if
// upstream processing fails.
func CreateUserAudioIsolation(c *gin.Context) {
	handleBilledAudioIsolation(c, true)
}

// CreateAPIAudioIsolation exposes ElevenLabs-compatible /v1/audio-isolation
// for API key callers with per-second quota billing.
func CreateAPIAudioIsolation(c *gin.Context) {
	handleBilledAudioIsolation(c, false)
}

// CreateUserSoundEffect bills dashboard users for /api/user/voices/sound-effects.
func CreateUserSoundEffect(c *gin.Context) {
	handleBilledSoundEffect(c, true)
}

// CreateAPISoundEffect exposes ElevenLabs-compatible /v1/sound-generation
// for API key callers with quota pre-consume and settlement.
func CreateAPISoundEffect(c *gin.Context) {
	handleBilledSoundEffect(c, false)
}

// CreateAPIMusic exposes ElevenLabs-compatible /v1/music for API key callers
// with per-second quota pre-consume and settlement.
func CreateAPIMusic(c *gin.Context) {
	handleBilledMusic(c, false, musicEndpointStandard)
}

// CreateAPIMusicStream exposes ElevenLabs-compatible /v1/music/stream for API
// key callers, forwarding the upstream audio stream as chunks arrive.
func CreateAPIMusicStream(c *gin.Context) {
	handleBilledMusic(c, false, musicEndpointStream)
}

// CreateAPIMusicDetailed exposes ElevenLabs-compatible /v1/music/detailed for
// API key callers, preserving the upstream multipart/mixed response (metadata
// + audio).
func CreateAPIMusicDetailed(c *gin.Context) {
	handleBilledMusic(c, false, musicEndpointDetailed)
}

// CreateUserMusic bills dashboard users for /api/user/voices/music, the music
// studio's session-authenticated entry into the same billed pipeline.
func CreateUserMusic(c *gin.Context) {
	handleBilledMusic(c, true, musicEndpointStandard)
}

// CreateAPIMusicPlan exposes ElevenLabs-compatible /v1/music/plan for API key
// callers. Generating a composition plan is free on ElevenLabs and does not
// spend quota, so the gateway only checks group/channel access and validates
// the request before forwarding it upstream.
func CreateAPIMusicPlan(c *gin.Context) {
	handleMusicPlan(c, false)
}

// CreateUserMusicPlan lets dashboard users generate a structured composition
// plan for the music studio via /api/user/voices/music/plan.
func CreateUserMusicPlan(c *gin.Context) {
	handleMusicPlan(c, true)
}

// CreateAPIStemSeparation exposes ElevenLabs-compatible /v1/music/stem-separation
// for API key callers with duration-based quota pre-consume and settlement.
func CreateAPIStemSeparation(c *gin.Context) {
	handleBilledStemSeparation(c, false)
}

// CreateUserStemSeparation lets dashboard users separate a music track into
// stems via /api/user/voices/music/stem-separation.
func CreateUserStemSeparation(c *gin.Context) {
	handleBilledStemSeparation(c, true)
}

func resolveOfficialVoiceBillingChannel(c *gin.Context, modelName string, isSession bool) (*model.Channel, string, error) {
	return resolveOfficialVoiceBillingChannelForPath(c, modelName, "/v1/audio/speech", isSession)
}

// resolveOfficialVoiceBillingChannelForPath is the same lookup, but requires
// the channel to serve the requested upstream path. Music lives on /v1/music,
// so an advanced custom channel configured for speech alone must not be picked
// for it.
func resolveOfficialVoiceBillingChannelForPath(c *gin.Context, modelName, requestPath string, isSession bool) (*model.Channel, string, error) {
	userId := c.GetInt("id")
	userCache, err := model.GetUserCache(userId)
	if err != nil {
		return nil, "", errors.New("读取用户信息失败，请刷新页面后再试")
	}

	usingGroup := model.OfficialCloneGroup
	if isSession {
		if userCache.Group != model.OfficialCloneGroup {
			usable := service.GetUserUsableGroups(userCache.Group)
			if _, ok := usable[model.OfficialCloneGroup]; !ok {
				return nil, "", errors.New("当前账号没有开通「语音-官方」分组权限，无法使用该功能")
			}
		}
	} else {
		tokenGroup := strings.TrimSpace(c.GetString("token_group"))
		if tokenGroup == "" {
			tokenGroup = strings.TrimSpace(c.GetString("group"))
		}
		if tokenGroup == "" || tokenGroup == "auto" {
			if userCache.Group != model.OfficialCloneGroup {
				usable := service.GetUserUsableGroups(userCache.Group)
				if _, ok := usable[model.OfficialCloneGroup]; !ok {
					return nil, "", errors.New("当前账号没有开通「语音-官方」分组权限，无法使用该功能")
				}
			}
		} else if tokenGroup != model.OfficialCloneGroup {
			return nil, "", errors.New("该功能仅支持在「语音-官方」分组使用，请更换或调整令牌分组")
		}
	}

	voiceFilter := []dto.ChannelFilter{{Kind: dto.FilterRequestPath, RequestPath: requestPath}}
	for _, candidateModel := range []string{modelName, "eleven-v4", "eleven-v3", "tts-1"} {
		if strings.TrimSpace(candidateModel) == "" {
			continue
		}
		channel, err := model.GetChannel(usingGroup, candidateModel, 0, voiceFilter)
		if err == nil && channel != nil && channel.Status == common.ChannelStatusEnabled {
			baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
			parsed, parseErr := url.Parse(baseURL)
			if parseErr == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Host != "" && len(channel.GetKeys()) > 0 {
				return channel, usingGroup, nil
			}
		}
	}
	return nil, "", errors.New("官方语音渠道暂时不可用，请稍后再试")
}

func respondVoiceBillingError(c *gin.Context, isSession bool, apiErr *types.NewAPIError) {
	if isSession {
		common.ApiErrorStatus(c, apiErr.StatusCode, apiErr)
		return
	}
	c.JSON(apiErr.StatusCode, gin.H{"error": apiErr.ToOpenAIError()})
}

func respondVoiceRequestError(c *gin.Context, isSession bool, status int, msg string) {
	if isSession {
		common.ApiErrorStatus(c, status, errors.New(msg))
		return
	}
	c.JSON(status, gin.H{
		"error": types.OpenAIError{
			Message: msg,
			Type:    "invalid_request_error",
			Code:    "invalid_request",
		},
	})
}

func detectIsolationExtension(filename, contentType string, raw []byte) string {
	ext := strings.ToLower(strings.TrimSpace(filepath.Ext(filename)))
	if ext != "" {
		return ext
	}
	ct := strings.ToLower(strings.TrimSpace(contentType))
	switch {
	case strings.Contains(ct, "mpeg"), strings.Contains(ct, "mp3"):
		return ".mp3"
	case strings.Contains(ct, "wav"):
		return ".wav"
	case strings.Contains(ct, "mp4"), strings.Contains(ct, "m4a"):
		return ".m4a"
	case strings.Contains(ct, "ogg"):
		return ".ogg"
	case strings.Contains(ct, "opus"):
		return ".opus"
	case strings.Contains(ct, "flac"):
		return ".flac"
	case strings.Contains(ct, "webm"):
		return ".webm"
	case strings.Contains(ct, "aac"):
		return ".aac"
	}
	sniff := strings.ToLower(http.DetectContentType(raw))
	switch {
	case strings.Contains(sniff, "mpeg"):
		return ".mp3"
	case strings.Contains(sniff, "wave"):
		return ".wav"
	case strings.Contains(sniff, "ogg"):
		return ".ogg"
	case strings.Contains(sniff, "webm"):
		return ".webm"
	}
	return ""
}

func probeAudioDurationFFprobe(ctx context.Context, raw []byte, ext string) (float64, error) {
	ffprobePath, err := exec.LookPath("ffprobe")
	if err != nil {
		return 0, err
	}
	pattern := "isolation-*"
	if ext != "" && !strings.ContainsAny(ext, `/\ `) {
		pattern += ext
	}
	tmp, err := os.CreateTemp("", pattern)
	if err != nil {
		return 0, err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return 0, err
	}
	if err := tmp.Close(); err != nil {
		return 0, err
	}
	cmd := exec.CommandContext(ctx, ffprobePath, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", tmpPath)
	out, err := cmd.Output()
	if err != nil {
		return 0, err
	}
	value, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil {
		return 0, err
	}
	return value, nil
}

func handleBilledAudioIsolation(c *gin.Context, isSession bool) {
	contentType := c.GetHeader("Content-Type")
	if !strings.HasPrefix(contentType, "multipart/form-data") {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "需要 multipart/form-data 上传音频")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxUserVoiceIsolationBytes+1<<20)
	if err := c.Request.ParseMultipartForm(maxUserVoiceIsolationBytes); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传音频不能超过 20 MB")
			return
		}
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "读取上传音频失败，请重试")
		return
	}
	var fileHeader *multipart.FileHeader
	for _, field := range []string{"audio", "file"} {
		if files := c.Request.MultipartForm.File[field]; len(files) > 0 {
			fileHeader = files[0]
			break
		}
	}
	if fileHeader == nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请先选择要去噪的音频文件")
		return
	}
	if fileHeader.Size > maxUserVoiceIsolationBytes {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传音频不能超过 20 MB")
		return
	}
	file, err := fileHeader.Open()
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "打不开上传的音频文件")
		return
	}
	defer func() { _ = file.Close() }()
	audioBytes, err := io.ReadAll(io.LimitReader(file, maxUserVoiceIsolationBytes+1))
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "读取音频数据失败")
		return
	}
	if len(audioBytes) == 0 {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传的音频文件是空的")
		return
	}
	if len(audioBytes) > maxUserVoiceIsolationBytes {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传音频不能超过 20 MB")
		return
	}

	ext := detectIsolationExtension(fileHeader.Filename, fileHeader.Header.Get("Content-Type"), audioBytes)
	duration, durErr := common.GetAudioDuration(c.Request.Context(), bytes.NewReader(audioBytes), ext)
	if durErr != nil || duration <= 0 || math.IsNaN(duration) || math.IsInf(duration, 0) {
		if probed, probeErr := probeAudioDurationFFprobe(c.Request.Context(), audioBytes, ext); probeErr == nil && probed > 0 {
			duration = probed
			durErr = nil
		}
	}
	if durErr != nil || duration <= 0 || math.IsNaN(duration) || math.IsInf(duration, 0) {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "无法识别音频时长，请上传 MP3、WAV、M4A 或 OGG 格式")
		return
	}
	if duration < minIsolationSeconds {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "音频时长至少需要 5 秒（官方去噪最低支持约 4.6 秒）")
		return
	}
	if duration > maxIsolationSeconds {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "单次去噪音频不能超过 5 分钟，请剪短后重试")
		return
	}

	channel, usingGroup, err := resolveOfficialVoiceBillingChannel(c, modelAudioIsolation, isSession)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusForbidden, err.Error())
		return
	}

	userCache, err := model.GetUserCache(c.GetInt("id"))
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "读取用户信息失败")
		return
	}
	usageFacts := map[string]any{"seconds": duration}
	quota, snap, clamp, err := service.ComputeVoiceUsageQuota(modelAudioIsolation, userCache.Group, usingGroup, usageFacts)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "计费配置出错，请联系站长")
		return
	}
	info, err := service.NewVoiceBillingRelayInfo(c, modelAudioIsolation, usingGroup, isSession, snap, clamp)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "初始化计费会话失败")
		return
	}
	if apiErr := service.PreConsumeBilling(c, quota, info); apiErr != nil {
		respondVoiceBillingError(c, isSession, apiErr)
		return
	}

	var forwardBody bytes.Buffer
	writer := multipart.NewWriter(&forwardBody)
	filename := filepath.Base(strings.TrimSpace(fileHeader.Filename))
	if filename == "" || filename == "." || filename == string(filepath.Separator) {
		filename = "audio" + ext
		if ext == "" {
			filename = "audio.mp3"
		}
	}
	part, err := writer.CreateFormFile("audio", filename)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Audio isolation request build failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "构造上游请求失败")
		return
	}
	if _, err := part.Write(audioBytes); err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Audio isolation request write failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "构造上游请求失败")
		return
	}
	_ = writer.Close()

	keys := channel.GetKeys()
	req, err := http.NewRequestWithContext(
		c.Request.Context(),
		http.MethodPost,
		strings.TrimRight(channel.GetBaseURL(), "/")+"/v1/audio-isolation",
		&forwardBody,
	)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Audio isolation request invalid")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "请求上游失败")
		return
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Accept", "audio/mpeg, application/json")
	req.Header.Set("Authorization", "Bearer "+keys[0])

	resp, err := officialVoiceClient.Do(req)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Audio isolation upstream request failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "去噪服务请求失败，额度已退还，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	payload, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceAudio+1))
	if err != nil || len(payload) > maxOfficialVoiceAudio {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Audio isolation response read failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "读取去噪结果失败，额度已退还，请稍后再试")
		return
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices || !strings.HasPrefix(resp.Header.Get("Content-Type"), "audio/") {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Audio isolation upstream returned error")})
		status := resp.StatusCode
		if status < http.StatusBadRequest {
			status = http.StatusBadGateway
		}
		respondVoiceRequestError(c, isSession, status, upstreamVoiceMessage(resp.StatusCode, payload))
		return
	}

	service.SettleVoiceOperationBilling(
		c,
		info,
		channel.Id,
		quota,
		int(math.Ceil(duration)),
		clamp,
		[]*common.Message{common.NewMessage(fmt.Sprintf("Audio isolation %.1fs", duration))},
	)
	c.Data(http.StatusOK, resp.Header.Get("Content-Type"), payload)
}

func handleBilledSoundEffect(c *gin.Context, isSession bool) {
	if c.Request.Body == nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求体不能为空")
		return
	}
	var req officialSoundEffectRequest
	if err := common.DecodeJson(io.LimitReader(c.Request.Body, maxOfficialVoiceJSON), &req); err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求参数格式不正确")
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请填写音效描述")
		return
	}
	if utf8.RuneCountInString(text) > maxSFXPromptRunes {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "音效描述不能超过 1000 个字符")
		return
	}
	payload := map[string]any{"text": text}
	billSeconds := defaultAutoSFXSeconds
	if req.DurationSeconds != nil {
		dur := *req.DurationSeconds
		if math.IsNaN(dur) || math.IsInf(dur, 0) || dur < minSFXSeconds || dur > maxSFXSeconds {
			respondVoiceRequestError(c, isSession, http.StatusBadRequest, "音效时长必须在 0.5 到 30 秒之间")
			return
		}
		payload["duration_seconds"] = dur
		billSeconds = dur
	}
	if req.PromptInfluence != nil {
		inf := *req.PromptInfluence
		if math.IsNaN(inf) || math.IsInf(inf, 0) || inf < 0 || inf > 1 {
			respondVoiceRequestError(c, isSession, http.StatusBadRequest, "提示词影响力必须在 0 到 1 之间")
			return
		}
		payload["prompt_influence"] = inf
	}
	if req.Loop {
		payload["loop"] = true
	}

	channel, usingGroup, err := resolveOfficialVoiceBillingChannel(c, modelSoundEffect, isSession)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusForbidden, err.Error())
		return
	}
	userCache, err := model.GetUserCache(c.GetInt("id"))
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "读取用户信息失败")
		return
	}
	usageFacts := map[string]any{"seconds": billSeconds}
	quota, snap, clamp, err := service.ComputeVoiceUsageQuota(modelSoundEffect, userCache.Group, usingGroup, usageFacts)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "计费配置出错，请联系站长")
		return
	}
	info, err := service.NewVoiceBillingRelayInfo(c, modelSoundEffect, usingGroup, isSession, snap, clamp)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "初始化计费会话失败")
		return
	}
	if apiErr := service.PreConsumeBilling(c, quota, info); apiErr != nil {
		respondVoiceBillingError(c, isSession, apiErr)
		return
	}

	encoded, err := common.Marshal(payload)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Sound effect encode failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "编码请求失败")
		return
	}
	keys := channel.GetKeys()
	httpReq, err := http.NewRequestWithContext(
		c.Request.Context(),
		http.MethodPost,
		strings.TrimRight(channel.GetBaseURL(), "/")+"/v1/sound-generation",
		bytes.NewReader(encoded),
	)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Sound effect request failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "请求上游失败")
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "audio/mpeg")
	httpReq.Header.Set("Authorization", "Bearer "+keys[0])

	resp, err := officialVoiceClient.Do(httpReq)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Sound effect upstream error")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "音效生成服务请求失败，额度已退还，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	audioBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceAudio+1))
	if err != nil || len(audioBytes) > maxOfficialVoiceAudio {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Sound effect read failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "读取音效结果失败，额度已退还，请稍后再试")
		return
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices || len(audioBytes) == 0 {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Sound effect upstream rejected")})
		status := resp.StatusCode
		if status < http.StatusBadRequest {
			status = http.StatusBadGateway
		}
		respondVoiceRequestError(c, isSession, status, upstreamVoiceMessage(resp.StatusCode, audioBytes))
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if !strings.HasPrefix(contentType, "audio/") {
		contentType = "audio/mpeg"
	}
	service.SettleVoiceOperationBilling(
		c,
		info,
		channel.Id,
		quota,
		int(math.Ceil(billSeconds)),
		clamp,
		[]*common.Message{common.NewMessage(fmt.Sprintf("Sound effect %.1fs", billSeconds))},
	)
	c.Data(http.StatusOK, contentType, audioBytes)
}

// billedMusicRequest is a validated /v1/music request: the upstream payload,
// the upstream path (with the output_format query), the billable seconds and
// the model id for the consume log.
type billedMusicRequest struct {
	payload      map[string]any
	upstreamPath string
	billSeconds  float64
	modelID      string
}

type musicEndpointMode string

const (
	musicEndpointStandard musicEndpointMode = "/v1/music"
	musicEndpointStream   musicEndpointMode = "/v1/music/stream"
	musicEndpointDetailed musicEndpointMode = "/v1/music/detailed"
)

func (m musicEndpointMode) withQuery(outputFormat string) string {
	base := string(m)
	if base == "" {
		base = string(musicEndpointStandard)
	}
	if format := strings.TrimSpace(outputFormat); format != "" {
		return base + "?output_format=" + url.QueryEscape(format)
	}
	return base
}

func (m musicEndpointMode) acceptHeader() string {
	if m == musicEndpointDetailed {
		return "multipart/mixed, application/json"
	}
	return "audio/mpeg"
}

func (m musicEndpointMode) isAllowedContentType(contentType string) bool {
	if m == musicEndpointDetailed {
		return strings.HasPrefix(strings.ToLower(contentType), "multipart/")
	}
	return strings.HasPrefix(strings.ToLower(contentType), "audio/")
}

// normalizeBilledMusicRequest validates a music request and derives everything
// the billed path needs before any quota is reserved. The requested length is
// the only billing multiplier in the request, so every path bounds it here:
// prompt requests commit to music_length_ms and plan requests to the sum of
// their section durations.
func normalizeBilledMusicRequest(req officialMusicRequest, outputFormat string) (*billedMusicRequest, error) {
	prompt := strings.TrimSpace(req.Prompt)
	plan := strings.TrimSpace(string(req.CompositionPlan))
	hasPrompt := prompt != ""
	hasPlan := plan != "" && plan != "null"
	if !hasPrompt && !hasPlan {
		return nil, errors.New("请填写音乐描述或作曲计划")
	}
	if hasPrompt && hasPlan {
		return nil, errors.New("音乐描述与作曲计划只能二选一")
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		modelID = "music_v2_5"
	}
	if modelID != "music_v1" && modelID != "music_v2" && modelID != "music_v2_5" {
		return nil, errors.New("不支持的音乐模型，可选 music_v1、music_v2、music_v2_5")
	}

	billed := &billedMusicRequest{
		payload:      map[string]any{"model_id": modelID},
		upstreamPath: "/v1/music",
		modelID:      modelID,
	}
	if hasPlan {
		if req.ForceInstrumental {
			return nil, errors.New("force_instrumental 仅支持音乐描述生成")
		}
		if req.MusicLengthMS != 0 {
			return nil, errors.New("music_length_ms 仅支持音乐描述生成")
		}
		var planBody map[string]any
		if err := common.UnmarshalJsonStr(plan, &planBody); err != nil || planBody == nil {
			return nil, errors.New("作曲计划格式不正确")
		}
		seconds, err := musicPlanBillSeconds(planBody)
		if err != nil {
			return nil, err
		}
		billed.payload["composition_plan"] = planBody
		billed.billSeconds = seconds
	} else {
		if utf8.RuneCountInString(prompt) > maxMusicPromptRunes {
			return nil, errors.New("音乐描述不能超过 2000 个字符")
		}
		length := req.MusicLengthMS
		if length == 0 {
			length = defaultMusicLengthMS
		}
		if length < minMusicLengthMS || length > maxMusicLengthMS {
			return nil, errors.New("音乐时长必须在 3 秒到 10 分钟之间")
		}
		billed.payload["prompt"] = prompt
		billed.payload["music_length_ms"] = length
		if req.ForceInstrumental {
			billed.payload["force_instrumental"] = true
		}
		billed.billSeconds = float64(length) / 1000
	}
	if req.Seed != nil {
		billed.payload["seed"] = *req.Seed
	}
	if finetune := strings.TrimSpace(req.FinetuneID); finetune != "" {
		billed.payload["finetune_id"] = finetune
	}
	if req.RespectSectionsDurations != nil {
		billed.payload["respect_sections_durations"] = *req.RespectSectionsDurations
	}
	if req.StoreForInpainting != nil {
		billed.payload["store_for_inpainting"] = *req.StoreForInpainting
	}
	if req.SignWithC2PA != nil {
		billed.payload["sign_with_c2pa"] = *req.SignWithC2PA
	}
	if req.WithTimestamps != nil {
		billed.payload["with_timestamps"] = *req.WithTimestamps
	}
	if format := strings.TrimSpace(outputFormat); format != "" {
		if !validMusicOutputFormat(format) {
			return nil, errors.New("output_format 仅支持字母、数字和下划线")
		}
		billed.upstreamPath += "?output_format=" + url.QueryEscape(format)
	}
	if req.WithTimestamps != nil {
		billed.payload["with_timestamps"] = *req.WithTimestamps
	}
	return billed, nil
}

func validMusicOutputFormat(format string) bool {
	if utf8.RuneCountInString(format) > 64 {
		return false
	}
	for _, r := range format {
		switch {
		case r >= 'a' && r <= 'z':
		case r >= '0' && r <= '9':
		case r == '_':
		default:
			return false
		}
	}
	return true
}

// musicPlanBillSeconds sums the section durations a composition plan commits
// to. Each section carries 3 s to 2 min upstream and the total is bounded by
// the same per-track ceiling as prompt requests, so the billable seconds stay
// within what one request can produce.
func musicPlanBillSeconds(plan map[string]any) (float64, error) {
	totalMS := 0.0
	for _, key := range []string{"chunks", "sections"} {
		raw, ok := plan[key]
		if !ok {
			continue
		}
		list, ok := raw.([]any)
		if !ok {
			return 0, errors.New("作曲计划格式不正确")
		}
		if len(list) > maxMusicPlanSections {
			return 0, fmt.Errorf("作曲计划段落不能超过 %d 个", maxMusicPlanSections)
		}
		for _, item := range list {
			section, ok := item.(map[string]any)
			if !ok {
				return 0, errors.New("作曲计划格式不正确")
			}
			value, present := section["duration_ms"]
			if !present {
				return 0, errors.New("作曲计划每段必须带 duration_ms")
			}
			duration, ok := value.(float64)
			if !ok || duration != math.Trunc(duration) || duration < minMusicSectionLenMS || duration > maxMusicSectionLenMS {
				return 0, errors.New("作曲计划每段时长必须是 3000 到 120000 毫秒")
			}
			totalMS += duration
			if totalMS > float64(maxMusicLengthMS) {
				return 0, errors.New("作曲计划总时长不能超过 10 分钟")
			}
		}
	}
	if totalMS < float64(minMusicLengthMS) {
		return 0, errors.New("作曲计划总时长不能少于 3 秒")
	}
	return totalMS / 1000, nil
}

type musicPlanRequest struct {
	Prompt                string          `json:"prompt"`
	MusicLengthMS         int             `json:"music_length_ms"`
	SourceCompositionPlan json.RawMessage `json:"source_composition_plan"`
	ModelID               string          `json:"model_id"`
}

func normalizeMusicPlanRequest(req musicPlanRequest) (map[string]any, error) {
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		return nil, errors.New("请填写音乐描述")
	}
	if utf8.RuneCountInString(prompt) > maxMusicPromptRunes {
		return nil, errors.New("音乐描述不能超过 2000 个字符")
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		modelID = "music_v2_5"
	}
	if modelID != "music_v1" && modelID != "music_v2" && modelID != "music_v2_5" {
		return nil, errors.New("不支持的音乐模型，可选 music_v1、music_v2、music_v2_5")
	}
	payload := map[string]any{
		"prompt":   prompt,
		"model_id": modelID,
	}
	if req.MusicLengthMS != 0 {
		if req.MusicLengthMS < minMusicLengthMS || req.MusicLengthMS > maxMusicLengthMS {
			return nil, errors.New("音乐时长必须在 3 秒到 10 分钟之间")
		}
		payload["music_length_ms"] = req.MusicLengthMS
	}
	sourcePlan := strings.TrimSpace(string(req.SourceCompositionPlan))
	if sourcePlan != "" && sourcePlan != "null" {
		var planBody map[string]any
		if err := common.UnmarshalJsonStr(sourcePlan, &planBody); err != nil || planBody == nil {
			return nil, errors.New("作曲计划格式不正确")
		}
		payload["source_composition_plan"] = planBody
	}
	return payload, nil
}

func handleMusicPlan(c *gin.Context, isSession bool) {
	if c.Request.Body == nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求体不能为空")
		return
	}
	var req musicPlanRequest
	if err := common.DecodeJson(io.LimitReader(c.Request.Body, maxOfficialVoiceJSON), &req); err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求参数格式不正确")
		return
	}
	payload, normErr := normalizeMusicPlanRequest(req)
	if normErr != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, normErr.Error())
		return
	}
	channel, _, err := resolveOfficialVoiceBillingChannelForPath(c, modelMusic, "/v1/music", isSession)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusForbidden, err.Error())
		return
	}
	encoded, err := common.Marshal(payload)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "编码请求失败")
		return
	}
	keys := channel.GetKeys()
	httpReq, err := http.NewRequestWithContext(
		c.Request.Context(),
		http.MethodPost,
		strings.TrimRight(channel.GetBaseURL(), "/")+"/v1/music/plan",
		bytes.NewReader(encoded),
	)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "请求上游失败")
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+keys[0])

	resp, err := officialVoiceClient.Do(httpReq)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "作曲计划服务请求失败，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceJSON+1))
	if err != nil || len(body) > maxOfficialVoiceJSON {
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "读取作曲计划结果失败，请稍后再试")
		return
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		status := resp.StatusCode
		if status < http.StatusBadRequest {
			status = http.StatusBadGateway
		}
		respondVoiceRequestError(c, isSession, status, upstreamVoiceMessage(resp.StatusCode, body))
		return
	}
	var parsed any
	if err := common.Unmarshal(body, &parsed); err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "作曲计划返回格式不正确")
		return
	}
	if isSession {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": parsed})
		return
	}
	c.Data(http.StatusOK, "application/json", body)
}

// handleBilledMusic generates a music track on the official account and bills
// the committed length. The length is bounded before it becomes a billing
// multiplier, and the pre-consumed quota is refunded whenever the upstream
// call fails.
func handleBilledMusic(c *gin.Context, isSession bool, mode musicEndpointMode) {
	if c.Request.Body == nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求体不能为空")
		return
	}
	var req officialMusicRequest
	if err := common.DecodeJson(io.LimitReader(c.Request.Body, maxOfficialVoiceJSON), &req); err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求参数格式不正确")
		return
	}
	outputFormat := c.Query("output_format")
	billed, normErr := normalizeBilledMusicRequest(req, outputFormat)
	if normErr != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, normErr.Error())
		return
	}
	if mode != musicEndpointDetailed {
		delete(billed.payload, "with_timestamps")
	}
	billed.upstreamPath = mode.withQuery(outputFormat)
	billSeconds := billed.billSeconds

	channel, usingGroup, err := resolveOfficialVoiceBillingChannelForPath(c, modelMusic, "/v1/music", isSession)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusForbidden, err.Error())
		return
	}
	userCache, err := model.GetUserCache(c.GetInt("id"))
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "读取用户信息失败")
		return
	}
	usageFacts := map[string]any{"seconds": billSeconds}
	quota, snap, clamp, err := service.ComputeVoiceUsageQuota(modelMusic, userCache.Group, usingGroup, usageFacts)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "计费配置出错，请联系站长")
		return
	}
	info, err := service.NewVoiceBillingRelayInfo(c, modelMusic, usingGroup, isSession, snap, clamp)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "初始化计费会话失败")
		return
	}
	if apiErr := service.PreConsumeBilling(c, quota, info); apiErr != nil {
		respondVoiceBillingError(c, isSession, apiErr)
		return
	}

	encoded, err := common.Marshal(billed.payload)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music encode failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "编码请求失败")
		return
	}
	keys := channel.GetKeys()
	httpReq, err := http.NewRequestWithContext(
		c.Request.Context(),
		http.MethodPost,
		strings.TrimRight(channel.GetBaseURL(), "/")+billed.upstreamPath,
		bytes.NewReader(encoded),
	)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music request invalid")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "请求上游失败")
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", mode.acceptHeader())
	httpReq.Header.Set("Authorization", "Bearer "+keys[0])

	resp, err := officialVoiceClient.Do(httpReq)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music upstream request failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "音乐生成服务请求失败，额度已退还，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)

	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		errBytes, _ := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceJSON))
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music upstream rejected")})
		status := resp.StatusCode
		if status < http.StatusBadRequest {
			status = http.StatusBadGateway
		}
		respondVoiceRequestError(c, isSession, status, upstreamVoiceMessage(resp.StatusCode, errBytes))
		return
	}

	if songID := resp.Header.Get("song-id"); songID != "" {
		c.Header("song-id", songID)
	}
	contentType := resp.Header.Get("Content-Type")
	if !mode.isAllowedContentType(contentType) {
		if mode == musicEndpointDetailed {
			contentType = "multipart/mixed"
		} else {
			contentType = "audio/mpeg"
		}
	}

	if mode == musicEndpointStream {
		// Stream chunks straight through while capping total bytes and
		// settling only if at least one byte was produced.
		c.Header("Content-Type", contentType)
		c.Status(http.StatusOK)
		flusher, canFlush := c.Writer.(http.Flusher)
		buf := make([]byte, 32*1024)
		var written int64
		var readErr error
		limited := io.LimitReader(resp.Body, maxOfficialVoiceAudio+1)
		for {
			n, err := limited.Read(buf)
			if n > 0 {
				if written+int64(n) > maxOfficialVoiceAudio {
					readErr = errors.New("music stream exceeded max size")
					break
				}
				if _, wErr := c.Writer.Write(buf[:n]); wErr != nil {
					readErr = wErr
					break
				}
				written += int64(n)
				if canFlush {
					flusher.Flush()
				}
			}
			if err == io.EOF {
				break
			}
			if err != nil {
				readErr = err
				break
			}
		}
		if written == 0 {
			service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music stream empty")})
			return
		}
		// Upstream already generated and delivered audio; bill the committed
		// length even if the caller disconnects mid-stream.
		_ = readErr
		service.SettleVoiceOperationBilling(
			c,
			info,
			channel.Id,
			quota,
			int(math.Ceil(billSeconds)),
			clamp,
			[]*common.Message{common.NewMessage(fmt.Sprintf("Music stream %.1fs (%s)", billSeconds, billed.modelID))},
		)
		return
	}

	audioBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceAudio+1))
	if err != nil || len(audioBytes) > maxOfficialVoiceAudio || len(audioBytes) == 0 {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music response read failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "读取音乐结果失败，额度已退还，请稍后再试")
		return
	}
	service.SettleVoiceOperationBilling(
		c,
		info,
		channel.Id,
		quota,
		int(math.Ceil(billSeconds)),
		clamp,
		[]*common.Message{common.NewMessage(fmt.Sprintf("Music %.1fs (%s)", billSeconds, billed.modelID))},
	)
	c.Data(http.StatusOK, contentType, audioBytes)
}

func normalizeStemVariationID(raw string) (string, error) {
	variation := strings.TrimSpace(raw)
	if variation == "" {
		return "six_stems_v1", nil
	}
	if variation != "two_stems_v1" && variation != "six_stems_v1" {
		return "", errors.New("不支持的分轨模式，可选 two_stems_v1 或 six_stems_v1")
	}
	return variation, nil
}

// handleBilledStemSeparation uploads an audio track to /v1/music/stem-separation,
// billing by validated audio duration and stem variation, and returns the ZIP
// archive of separated stems. Pre-consumed quota is refunded on upstream error.
func handleBilledStemSeparation(c *gin.Context, isSession bool) {
	if !strings.HasPrefix(c.GetHeader("Content-Type"), "multipart/form-data") {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "需要 multipart/form-data 上传音频")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxUserStemSeparationBytes+1<<20)
	if err := c.Request.ParseMultipartForm(maxUserStemSeparationBytes); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传音频不能超过 64 MB")
			return
		}
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "读取上传音频失败，请重试")
		return
	}
	var fileHeader *multipart.FileHeader
	for _, field := range []string{"file", "audio"} {
		if files := c.Request.MultipartForm.File[field]; len(files) > 0 {
			fileHeader = files[0]
			break
		}
	}
	if fileHeader == nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请先选择要分轨的音频文件")
		return
	}
	if fileHeader.Size > maxUserStemSeparationBytes {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传音频不能超过 64 MB")
		return
	}
	stemVariation, varErr := normalizeStemVariationID(c.PostForm("stem_variation_id"))
	if varErr != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, varErr.Error())
		return
	}
	outputFormat := strings.TrimSpace(c.Query("output_format"))
	if outputFormat != "" && !validMusicOutputFormat(outputFormat) {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "output_format 仅支持字母、数字和下划线")
		return
	}
	signWithC2PA := strings.TrimSpace(c.PostForm("sign_with_c2pa"))

	file, err := fileHeader.Open()
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "打不开上传的音频文件")
		return
	}
	defer func() { _ = file.Close() }()
	audioBytes, err := io.ReadAll(io.LimitReader(file, maxUserStemSeparationBytes+1))
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "读取音频数据失败")
		return
	}
	if len(audioBytes) == 0 {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传的音频文件是空的")
		return
	}
	if len(audioBytes) > maxUserStemSeparationBytes {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "上传音频不能超过 64 MB")
		return
	}

	ext := detectIsolationExtension(fileHeader.Filename, fileHeader.Header.Get("Content-Type"), audioBytes)
	duration, durErr := common.GetAudioDuration(c.Request.Context(), bytes.NewReader(audioBytes), ext)
	if durErr != nil || duration <= 0 || math.IsNaN(duration) || math.IsInf(duration, 0) {
		if probed, probeErr := probeAudioDurationFFprobe(c.Request.Context(), audioBytes, ext); probeErr == nil && probed > 0 {
			duration = probed
			durErr = nil
		}
	}
	if durErr != nil || duration <= 0 || math.IsNaN(duration) || math.IsInf(duration, 0) {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "无法识别音频时长，请上传 MP3、WAV、M4A 或 OGG 格式")
		return
	}
	if duration < minStemSeparationSeconds {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "音频时长至少需要 1 秒")
		return
	}
	if duration > maxStemSeparationSeconds {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "单次分轨音频不能超过 10 分钟，请剪短后重试")
		return
	}

	channel, usingGroup, err := resolveOfficialVoiceBillingChannelForPath(c, modelMusic, "/v1/music", isSession)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusForbidden, err.Error())
		return
	}
	userCache, err := model.GetUserCache(c.GetInt("id"))
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "读取用户信息失败")
		return
	}
	usageFacts := map[string]any{
		"seconds":           duration,
		"stem_variation_id": stemVariation,
	}
	quota, snap, clamp, err := service.ComputeVoiceUsageQuota(modelStemSeparation, userCache.Group, usingGroup, usageFacts)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "计费配置出错，请联系站长")
		return
	}
	info, err := service.NewVoiceBillingRelayInfo(c, modelStemSeparation, usingGroup, isSession, snap, clamp)
	if err != nil {
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "初始化计费会话失败")
		return
	}
	if apiErr := service.PreConsumeBilling(c, quota, info); apiErr != nil {
		respondVoiceBillingError(c, isSession, apiErr)
		return
	}

	var forwardBody bytes.Buffer
	writer := multipart.NewWriter(&forwardBody)
	filename := filepath.Base(strings.TrimSpace(fileHeader.Filename))
	if filename == "" || filename == "." || filename == string(filepath.Separator) {
		filename = "audio" + ext
		if ext == "" {
			filename = "audio.mp3"
		}
	}
	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Stem separation request build failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "构造上游请求失败")
		return
	}
	if _, err := part.Write(audioBytes); err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Stem separation request write failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "构造上游请求失败")
		return
	}
	_ = writer.WriteField("stem_variation_id", stemVariation)
	if signWithC2PA == "true" || signWithC2PA == "false" {
		_ = writer.WriteField("sign_with_c2pa", signWithC2PA)
	}
	_ = writer.Close()

	upstreamPath := "/v1/music/stem-separation"
	if outputFormat != "" {
		upstreamPath += "?output_format=" + url.QueryEscape(outputFormat)
	}
	keys := channel.GetKeys()
	httpReq, err := http.NewRequestWithContext(
		c.Request.Context(),
		http.MethodPost,
		strings.TrimRight(channel.GetBaseURL(), "/")+upstreamPath,
		&forwardBody,
	)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Stem separation request invalid")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "请求上游失败")
		return
	}
	httpReq.Header.Set("Content-Type", writer.FormDataContentType())
	httpReq.Header.Set("Accept", "application/zip, application/octet-stream, application/json")
	httpReq.Header.Set("Authorization", "Bearer "+keys[0])

	resp, err := officialVoiceClient.Do(httpReq)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Stem separation upstream request failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "音轨分离服务请求失败，额度已退还，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	// Separated stems are returned as a ZIP archive of 2 or 6 tracks, which can
	// be larger than a single track; cap at 128 MB to stay bounded.
	const maxStemArchiveBytes = 128 << 20
	zipBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxStemArchiveBytes+1))
	if err != nil || len(zipBytes) > maxStemArchiveBytes || len(zipBytes) == 0 {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Stem separation response read failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "读取分轨结果失败，额度已退还，请稍后再试")
		return
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Stem separation upstream rejected")})
		status := resp.StatusCode
		if status < http.StatusBadRequest {
			status = http.StatusBadGateway
		}
		respondVoiceRequestError(c, isSession, status, upstreamVoiceMessage(resp.StatusCode, zipBytes))
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if strings.Contains(strings.ToLower(contentType), "application/json") {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(duration)), clamp, []*common.Message{common.NewMessage("Stem separation returned json error")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, upstreamVoiceMessage(resp.StatusCode, zipBytes))
		return
	}
	if contentType == "" {
		contentType = "application/zip"
	}
	if disposition := resp.Header.Get("Content-Disposition"); disposition != "" {
		c.Header("Content-Disposition", disposition)
	}
	service.SettleVoiceOperationBilling(
		c,
		info,
		channel.Id,
		quota,
		int(math.Ceil(duration)),
		clamp,
		[]*common.Message{common.NewMessage(fmt.Sprintf("Stem separation %.1fs (%s)", duration, stemVariation))},
	)
	c.Data(http.StatusOK, contentType, zipBytes)
}
