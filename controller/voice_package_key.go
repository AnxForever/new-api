package controller

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
)

const voicePackageSpeechPath = "/v1/internal/voice-package/speech"

var voicePackageChannelResolver = func(modelName string) (*model.Channel, error) {
	filter := []dto.ChannelFilter{{Kind: dto.FilterRequestPath, RequestPath: "/v1/audio/speech"}}
	channel, err := model.GetChannel(model.ElevenLabsCloneGroup, modelName, 0, filter)
	if err != nil {
		return nil, err
	}
	if channel == nil || channel.Status != common.ChannelStatusEnabled || len(channel.GetKeys()) == 0 {
		return nil, common.NewMessage("Voice package speech is unavailable")
	}
	return channel, nil
}

func VoiceTeamCharsExhaustedMessage(used, limit int, periodEnd int64) string {
	resume := "下个套餐周期"
	if periodEnd > 0 {
		resume = time.Unix(periodEnd, 0).Format("2006-01-02") + " 之后"
	}
	return fmt.Sprintf("这个套餐的语音字符额度已经用完了：已用 %d / 共 %d 字，%s自动恢复。", used, limit, resume)
}

type voicePackageKeyView struct {
	Id         int    `json:"id"`
	Name       string `json:"name"`
	KeyPrefix  string `json:"key_prefix"`
	CreatedAt  int64  `json:"created_at"`
	LastUsedAt int64  `json:"last_used_at"`
}

type voicePackageKeyResponse struct {
	Keys       []voicePackageKeyView `json:"keys"`
	BaseURL    string                `json:"base_url"`
	SpeechURL  string                `json:"speech_url"`
	CharsLimit int                   `json:"chars_limit"`
	CharsUsed  int                   `json:"chars_used"`
	PeriodEnd  int64                 `json:"period_end"`
}

func voicePackageKeyPayload(c *gin.Context, keys []model.VoicePackageKey) voicePackageKeyResponse {
	payload := voicePackageKeyResponse{
		Keys:      make([]voicePackageKeyView, 0, len(keys)),
		BaseURL:   voicePackagePublicBaseURL(c),
		SpeechURL: voicePackagePublicBaseURL(c) + "/audio/speech",
	}
	for _, key := range keys {
		payload.Keys = append(payload.Keys, voicePackageKeyView{
			Id: key.Id, Name: key.Name, KeyPrefix: key.KeyPrefix,
			CreatedAt: key.CreatedAt, LastUsedAt: key.LastUsedAt,
		})
	}
	if usage, err := model.VoiceTeamCharUsageForUser(c.GetInt("id")); err == nil && usage != nil {
		payload.CharsLimit = usage.CharsLimit
		payload.CharsUsed = usage.CharsUsed
		payload.PeriodEnd = usage.PeriodEnd
	}
	return payload
}

func voicePackagePublicBaseURL(c *gin.Context) string {
	if configured := strings.TrimSpace(os.Getenv("VOICE_PACKAGE_PUBLIC_BASE_URL")); configured != "" {
		return strings.TrimRight(configured, "/")
	}
	scheme := "http"
	if c.Request.TLS != nil || strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	return scheme + "://" + c.Request.Host + "/v1/voice-package"
}

func ListVoicePackageKeys(c *gin.Context) {
	keys, err := model.ListVoicePackageKeys(c.GetInt("id"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, voicePackageKeyPayload(c, keys))
}

func CreateVoicePackageKey(c *gin.Context) {
	var request struct {
		Name string `json:"name"`
	}
	if err := common.DecodeJson(c.Request.Body, &request); err != nil {
		common.ApiError(c, common.NewMessage("Invalid request"))
		return
	}
	key, plaintext, err := model.CreateVoicePackageKey(c.GetInt("id"), request.Name)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	payload := voicePackageKeyPayload(c, []model.VoicePackageKey{*key})
	payload.Keys = []voicePackageKeyView{{
		Id: key.Id, Name: key.Name, KeyPrefix: key.KeyPrefix,
		CreatedAt: key.CreatedAt, LastUsedAt: key.LastUsedAt,
	}}
	common.ApiSuccess(c, gin.H{
		"key":         plaintext,
		"keys":        payload.Keys,
		"base_url":    payload.BaseURL,
		"speech_url":  payload.SpeechURL,
		"chars_limit": payload.CharsLimit,
		"chars_used":  payload.CharsUsed,
		"period_end":  payload.PeriodEnd,
	})
}

func RevokeVoicePackageKey(c *gin.Context) {
	keyId, err := strconv.Atoi(c.Param("id"))
	if err != nil || keyId <= 0 {
		common.ApiError(c, common.NewMessage("Key not found"))
		return
	}
	if err := model.RevokeVoicePackageKey(c.GetInt("id"), keyId); err != nil {
		common.ApiError(c, common.NewMessage("Key not found"))
		return
	}
	common.ApiSuccess(c, gin.H{"revoked": true})
}

// CreateVoicePackageSpeech is the workbench-only API path. It authenticates a
// package key, reserves the member's characters, and calls the adapter without
// TokenAuth, Distribute, channel selection, or relay wallet billing.
func CreateVoicePackageSpeech(c *gin.Context) {
	var request struct {
		Model         string         `json:"model"`
		Input         string         `json:"input"`
		Voice         string         `json:"voice"`
		VoiceSettings map[string]any `json:"voice_settings"`
		LanguageCode  string         `json:"language_code"`
	}
	if err := common.DecodeJson(io.LimitReader(c.Request.Body, 1<<20), &request); err != nil {
		writeVoicePackageSpeechError(c, http.StatusBadRequest, "Invalid JSON request")
		return
	}
	request.Model = strings.TrimSpace(request.Model)
	request.Input = strings.TrimSpace(request.Input)
	request.Voice = strings.TrimSpace(request.Voice)
	if request.Model == "" || request.Input == "" || request.Voice == "" {
		writeVoicePackageSpeechError(c, http.StatusBadRequest, "model, input and voice are required")
		return
	}
	charCount := utf8.RuneCountInString(request.Input)
	if charCount > 10000 {
		writeVoicePackageSpeechError(c, http.StatusBadRequest, "input exceeds 10000 characters")
		return
	}
	userId := c.GetInt(middleware.VoicePackageUserIdKey)
	teamId := c.GetInt(middleware.VoicePackageTeamIdKey)
	memberId := c.GetInt(middleware.VoicePackageMemberIdKey)
	upstreamVoice, err := model.ResolveVoicePackageVoice(userId, request.Voice)
	if err != nil {
		writeVoicePackageSpeechError(c, http.StatusBadRequest, err.Error())
		return
	}
	var team model.VoiceTeam
	if err := model.DB.Where("id = ? AND status = ? AND end_time > ?", teamId, model.VoiceTeamStatusActive, common.GetTimestamp()).First(&team).Error; err != nil {
		writeVoicePackageSpeechError(c, http.StatusForbidden, "Voice package is not active")
		return
	}
	if team.KeyId == "" {
		writeVoicePackageSpeechError(c, http.StatusServiceUnavailable, "The package's dedicated account is not ready")
		return
	}
	internalToken := strings.TrimSpace(os.Getenv("VOICE_PACKAGE_INTERNAL_TOKEN"))
	if internalToken == "" {
		writeVoicePackageSpeechError(c, http.StatusServiceUnavailable, "Voice package speech is not configured")
		return
	}
	channel, err := voicePackageChannelResolver(request.Model)
	if err != nil {
		writeVoicePackageSpeechError(c, http.StatusServiceUnavailable, "Voice package speech is unavailable")
		return
	}
	requestId := strings.TrimSpace(c.GetHeader("X-Request-ID"))
	if requestId == "" {
		requestId = c.GetString(common.RequestIdKey)
	}
	if requestId == "" {
		requestId, _ = common.GenerateRandomCharsKey(24)
	}
	payload := map[string]any{
		"team": team.PlacementName(), "key_id": team.KeyId,
		"member_id": memberId, "request_id": requestId,
		"model": request.Model, "voice": upstreamVoice, "text": request.Input,
	}
	if len(request.VoiceSettings) > 0 {
		payload["voice_settings"] = request.VoiceSettings
	}
	if request.LanguageCode != "" {
		payload["language_code"] = request.LanguageCode
	}
	body, err := common.Marshal(payload)
	if err != nil {
		writeVoicePackageSpeechError(c, http.StatusInternalServerError, "Unable to prepare speech request")
		return
	}
	hashPayload := map[string]any{
		"team": team.PlacementName(), "user_id": userId, "request_id": requestId,
		"model": request.Model, "voice": upstreamVoice, "text": request.Input,
	}
	if len(request.VoiceSettings) > 0 {
		hashPayload["voice_settings"] = request.VoiceSettings
	}
	if request.LanguageCode != "" {
		hashPayload["language_code"] = request.LanguageCode
	}
	hashBody, err := common.Marshal(hashPayload)
	if err != nil {
		writeVoicePackageSpeechError(c, http.StatusInternalServerError, "Unable to prepare speech request")
		return
	}
	requestHash := fmt.Sprintf("%x", sha256.Sum256(hashBody))
	start, err := model.BeginVoicePackageSpeechRequest(userId, teamId, memberId, requestId, requestHash, charCount)
	if err != nil {
		if errors.Is(err, model.ErrVoicePackageRequestConflict) {
			writeVoicePackageSpeechError(c, http.StatusConflict, "This request ID was already used for different speech input")
			return
		}
		writeVoicePackageSpeechError(c, http.StatusBadRequest, err.Error())
		return
	}
	if !start.Started {
		switch start.Status {
		case model.VoicePackageSpeechUnknown:
			writeVoicePackageSpeechError(c, http.StatusGatewayTimeout, "Speech outcome is unknown; check usage before retrying")
		case model.VoicePackageSpeechSucceeded:
			writeVoicePackageSpeechError(c, http.StatusConflict, "This speech request was already processed")
		default:
			writeVoicePackageSpeechError(c, http.StatusConflict, "This speech request is already being processed")
		}
		return
	}
	reservation, err := model.ReserveVoiceTeamChars(userId, teamId, charCount)
	if err != nil {
		recordVoicePackageSpeechOutcome(teamId, memberId, requestId, model.VoicePackageSpeechFailed)
		if errors.Is(err, model.ErrVoiceTeamNotActive) {
			writeVoicePackageSpeechError(c, http.StatusForbidden, "Voice package is not active")
			return
		}
		if exhausted, ok := err.(*model.VoiceTeamCharsExhaustedError); ok {
			message := VoiceTeamCharsExhaustedMessage(exhausted.Used, exhausted.Limit, exhausted.PeriodEnd)
			writeVoicePackageSpeechError(c, http.StatusTooManyRequests, message)
			return
		}
		writeVoicePackageSpeechError(c, http.StatusInternalServerError, "Unable to reserve voice package characters")
		return
	}
	status, responseBody, contentType, submitUnknown, err := voicePackageAdapterRequest(c.Request.Context(), channel, body, internalToken)
	if err != nil || submitUnknown {
		// The upstream may have produced audio before the connection failed.
		// Keep the reservation and block a second submission of this request.
		recordVoicePackageSpeechOutcome(teamId, memberId, requestId, model.VoicePackageSpeechUnknown)
		writeVoicePackageSpeechError(c, http.StatusGatewayTimeout, "Speech outcome is unknown; check usage before retrying")
		return
	}
	if status < 200 || status >= 300 {
		if err := model.RejectVoicePackageSpeechRequest(reservation, teamId, memberId, requestId); err != nil {
			recordVoicePackageSpeechOutcome(teamId, memberId, requestId, model.VoicePackageSpeechUnknown)
			common.SysError(common.LogText("release rejected voice package speech characters: %v", err))
			writeVoicePackageSpeechError(c, http.StatusBadGateway, "Speech was rejected, but character reconciliation is pending; do not retry with a new request ID")
			return
		}
		if len(responseBody) == 0 {
			writeVoicePackageSpeechError(c, status, "Speech request failed")
			return
		}
		c.Data(status, contentType, responseBody)
		return
	}
	recordVoicePackageSpeechOutcome(teamId, memberId, requestId, model.VoicePackageSpeechSucceeded)
	c.Header("X-Character-Count", fmt.Sprint(charCount))
	c.Data(status, contentType, responseBody)
}

func recordVoicePackageSpeechOutcome(teamId, memberId int, requestId, status string) {
	if err := model.FinishVoicePackageSpeechRequest(teamId, memberId, requestId, status); err != nil {
		common.SysError(common.LogText("record voice package speech outcome: %v", err))
	}
}

func voicePackageAdapterRequest(ctx context.Context, channel *model.Channel, body []byte, internalToken string) (int, []byte, string, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(channel.GetBaseURL(), "/")+voicePackageSpeechPath, bytes.NewReader(body))
	if err != nil {
		return 0, nil, "", false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "audio/mpeg, application/json")
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	req.Header.Set("X-Voice-Package-Internal-Token", internalToken)
	resp, err := voiceProxyClient.Do(req)
	if err != nil {
		return 0, nil, "", true, err
	}
	defer resp.Body.Close()
	responseBody, err := io.ReadAll(io.LimitReader(resp.Body, (32<<20)+1))
	if err != nil {
		return resp.StatusCode, nil, "", true, err
	}
	if len(responseBody) > 32<<20 {
		return resp.StatusCode, nil, "", true, fmt.Errorf("voice package audio response too large")
	}
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	return resp.StatusCode, responseBody, contentType, resp.Header.Get("X-TTS-Submit-Unknown") == "1", nil
}

func writeVoicePackageSpeechError(c *gin.Context, status int, message string) {
	c.Header("Content-Type", "application/json; charset=utf-8")
	c.AbortWithStatusJSON(status, gin.H{"error": gin.H{"message": message, "type": "upstream_error"}})
}
