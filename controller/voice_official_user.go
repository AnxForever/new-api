package controller

import (
	"bytes"
	"context"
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

	maxUserVoiceIsolationBytes = 20 << 20
	minIsolationSeconds        = 4.6
	maxIsolationSeconds        = 300.0
	defaultAutoSFXSeconds      = 5.0
	minSFXSeconds              = 0.5
	maxSFXSeconds              = 30.0
	maxSFXPromptRunes          = 1000
	// The upstream music endpoint accepts 3 s to 5 min; the adapter caps a
	// single track at two minutes to bound one request's credit spend, so the
	// billable ceiling matches what can actually be produced.
	defaultMusicLengthMS = 30000
	minMusicLengthMS     = 3000
	maxMusicLengthMS     = 120000
	maxMusicPromptRunes  = 2000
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
	handleBilledMusic(c, false)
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

// handleBilledMusic generates a music track on the official account and bills
// the requested length. The length is bounded before it becomes a billing
// multiplier, and the pre-consumed quota is refunded whenever the upstream
// call fails.
func handleBilledMusic(c *gin.Context, isSession bool) {
	if c.Request.Body == nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求体不能为空")
		return
	}
	var req officialMusicRequest
	if err := common.DecodeJson(io.LimitReader(c.Request.Body, maxOfficialVoiceJSON), &req); err != nil {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请求参数格式不正确")
		return
	}
	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "请填写音乐描述")
		return
	}
	if utf8.RuneCountInString(prompt) > maxMusicPromptRunes {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "音乐描述不能超过 2000 个字符")
		return
	}
	length := req.MusicLengthMS
	if length == 0 {
		length = defaultMusicLengthMS
	}
	if length < minMusicLengthMS || length > maxMusicLengthMS {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "音乐时长必须在 3 秒到 2 分钟之间")
		return
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		modelID = "music_v2_5"
	}
	if modelID != "music_v1" && modelID != "music_v2" && modelID != "music_v2_5" {
		respondVoiceRequestError(c, isSession, http.StatusBadRequest, "不支持的音乐模型，可选 music_v1、music_v2、music_v2_5")
		return
	}
	payload := map[string]any{
		"prompt":          prompt,
		"music_length_ms": length,
		"model_id":        modelID,
	}
	if req.ForceInstrumental {
		payload["force_instrumental"] = true
	}
	billSeconds := float64(length) / 1000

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

	encoded, err := common.Marshal(payload)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music encode failed")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "编码请求失败")
		return
	}
	keys := channel.GetKeys()
	httpReq, err := http.NewRequestWithContext(
		c.Request.Context(),
		http.MethodPost,
		strings.TrimRight(channel.GetBaseURL(), "/")+"/v1/music",
		bytes.NewReader(encoded),
	)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music request invalid")})
		respondVoiceRequestError(c, isSession, http.StatusInternalServerError, "请求上游失败")
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "audio/mpeg")
	httpReq.Header.Set("Authorization", "Bearer "+keys[0])

	resp, err := officialVoiceClient.Do(httpReq)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music upstream request failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "音乐生成服务请求失败，额度已退还，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	audioBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceAudio+1))
	if err != nil || len(audioBytes) > maxOfficialVoiceAudio {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music response read failed")})
		respondVoiceRequestError(c, isSession, http.StatusBadGateway, "读取音乐结果失败，额度已退还，请稍后再试")
		return
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices || len(audioBytes) == 0 {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, int(math.Ceil(billSeconds)), clamp, []*common.Message{common.NewMessage("Music upstream rejected")})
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
		[]*common.Message{common.NewMessage(fmt.Sprintf("Music %.1fs (%s)", billSeconds, modelID))},
	)
	c.Data(http.StatusOK, contentType, audioBytes)
}
