package controller

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// Voice tools are the upstream account's advanced speech features (task
// history, speech-to-text, dubbing, voice changer and dialogue). They run on
// the shared provider account, so every task is account-scoped: exposing them
// to regular users would leak other users' texts and spend the account's
// credits without a price. They stay behind AdminAuth until pricing and
// per-user ownership exist.
const (
	maxVoiceToolJSONBytes = 1 << 20
	maxVoiceToolUpload    = 64 << 20
)

// The adapter lives on the same host as this process, so both clients skip
// redirects: a redirecting base URL must not forward the channel key.
var voiceToolTransferClient = &http.Client{
	Timeout: 15 * time.Minute,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func voiceToolKind(c *gin.Context) (string, bool) {
	kind := strings.TrimSpace(c.Query("kind"))
	if kind == "" {
		kind = "tts"
	}
	switch kind {
	case "tts", "stt", "dubbing", "changer":
		return kind, true
	}
	return "", false
}

// voiceToolChannel resolves the speech channel that serves the requested
// model, defaulting to the standard TTS model so the admin page only has to
// pick a model when a site runs several speech channels.
func voiceToolChannel(c *gin.Context) (*model.Channel, error) {
	modelName := strings.TrimSpace(c.Query("model"))
	if modelName == "" {
		modelName = "eleven-v4"
	}
	return resolveVoiceChannel(c, modelName)
}

func writeVoiceToolJSON(c *gin.Context, status int, payload []byte) {
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}
	if status == http.StatusNoContent || len(strings.TrimSpace(string(payload))) == 0 {
		common.ApiSuccess(c, nil)
		return
	}
	var data any
	if err := common.Unmarshal(payload, &data); err != nil {
		common.ApiErrorMsg(c, "上游返回了无法识别的数据")
		return
	}
	common.ApiSuccess(c, data)
}

// GetVoiceToolHistory lists the upstream account's tasks of one kind.
func GetVoiceToolHistory(c *gin.Context) {
	kind, ok := voiceToolKind(c)
	if !ok {
		common.ApiErrorMsg(c, "不支持的任务类型")
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	query := make([]string, 0, 2)
	if value := strings.TrimSpace(c.Query("page")); value != "" {
		page, convErr := strconv.Atoi(value)
		if convErr != nil || page < 0 {
			common.ApiErrorMsg(c, "页码必须是大于等于 0 的整数")
			return
		}
		query = append(query, "page="+strconv.Itoa(page))
	}
	if value := strings.TrimSpace(c.Query("page_size")); value != "" {
		size, convErr := strconv.Atoi(value)
		if convErr != nil || size < 1 || size > 100 {
			common.ApiErrorMsg(c, "每页数量必须在 1 到 100 之间")
			return
		}
		query = append(query, "page_size="+strconv.Itoa(size))
	}
	path := voiceToolListPath(kind)
	if len(query) > 0 {
		path += "?" + strings.Join(query, "&")
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, path, nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "读取上游任务失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

func voiceToolListPath(kind string) string {
	switch kind {
	case "stt":
		return "/v1/speech-to-text"
	case "dubbing":
		return "/v1/aidubbing/history"
	case "changer":
		return "/v1/voice-changer/history"
	default:
		return "/v1/history"
	}
}

func voiceToolTaskPath(kind string, taskID string, suffix string) string {
	var base string
	switch kind {
	case "stt":
		base = "/v1/speech-to-text/"
	case "dubbing":
		base = "/v1/aidubbing/history/"
	case "changer":
		base = "/v1/voice-changer/history/"
	default:
		base = "/v1/history/"
	}
	return base + taskID + suffix
}

func validVoiceTaskID(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z') && !(r >= 'A' && r <= 'Z') &&
			!(r >= '0' && r <= '9') && r != '-' && r != '_' {
			return false
		}
	}
	return true
}

// GetVoiceToolTask returns one task, including its transcript or result URLs.
func GetVoiceToolTask(c *gin.Context) {
	kind, ok := voiceToolKind(c)
	if !ok || !validVoiceTaskID(c.Param("id")) {
		common.ApiErrorMsg(c, "任务不存在")
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, voiceToolTaskPath(kind, c.Param("id"), ""), nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "读取任务失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// GetVoiceToolTaskFile streams a result file (audio, dubbed video or subtitle)
// so the browser never sees the provider host or its key.
func GetVoiceToolTaskFile(c *gin.Context) {
	kind, ok := voiceToolKind(c)
	if !ok || !validVoiceTaskID(c.Param("id")) {
		common.ApiErrorMsg(c, "任务不存在")
		return
	}
	name := strings.TrimSpace(c.Param("file"))
	if name != "audio" && name != "srt" {
		common.ApiErrorMsg(c, "不支持的文件类型")
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	path := voiceToolTaskPath(kind, c.Param("id"), "/"+name)
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodGet, baseURL+path, nil)
	if err != nil {
		common.ApiErrorMsg(c, "请求上游失败")
		return
	}
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	resp, err := voiceToolTransferClient.Do(req)
	if err != nil {
		common.ApiErrorMsg(c, "下载任务文件失败: "+err.Error())
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		payload, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		common.ApiErrorMsg(c, upstreamVoiceMessage(resp.StatusCode, payload))
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	c.Header("Content-Type", contentType)
	c.Header("Cache-Control", "private, max-age=300")
	if name == "srt" {
		c.Header("Content-Disposition", `attachment; filename="subtitle.srt"`)
	}
	c.Status(http.StatusOK)
	_, _ = io.Copy(c.Writer, resp.Body)
}

// RetryVoiceToolTask re-queues a task on the upstream account.
func RetryVoiceToolTask(c *gin.Context) {
	kind, ok := voiceToolKind(c)
	if !ok || !validVoiceTaskID(c.Param("id")) {
		common.ApiErrorMsg(c, "任务不存在")
		return
	}
	if kind == "stt" {
		common.ApiErrorMsg(c, "转写任务不支持重试")
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	path := voiceToolTaskPath(kind, c.Param("id"), "/retry")
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, path, nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "重试任务失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// DeleteVoiceToolTask removes a task and its stored files upstream.
func DeleteVoiceToolTask(c *gin.Context) {
	kind, ok := voiceToolKind(c)
	if !ok || !validVoiceTaskID(c.Param("id")) {
		common.ApiErrorMsg(c, "任务不存在")
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodDelete, voiceToolTaskPath(kind, c.Param("id"), ""), nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "删除任务失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// GetVoiceToolLanguages lists the languages a provider supports.
func GetVoiceToolLanguages(c *gin.Context) {
	provider := strings.ToLower(strings.TrimSpace(c.Query("provider")))
	switch provider {
	case "", "elevenlabs", "minimax", "capcut":
	default:
		common.ApiErrorMsg(c, "不支持的语音供应商")
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	path := "/v1/languages"
	if provider != "" {
		path += "?provider=" + provider
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, path, nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "读取语言列表失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// GetVoiceToolModels lists the upstream speech model catalog.
func GetVoiceToolModels(c *gin.Context) {
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, "/v1/models", nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "读取模型列表失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// GetVoiceAccountHealth reports the official account's remaining monthly
// credits and each key's health. It is a read-only proxy: the adapter reads the
// subscription endpoint and may cache the answer for 20 seconds.
func GetVoiceAccountHealth(c *gin.Context) {
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, "/v1/official-account", nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "读取官方账号额度失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// proxyVoiceToolJSON forwards a JSON request to the adapter.
func proxyVoiceToolJSON(c *gin.Context, path string, required bool) {
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, maxVoiceToolJSONBytes+1))
	if err != nil || len(body) > maxVoiceToolJSONBytes {
		common.ApiErrorMsg(c, "请求体过大")
		return
	}
	if required {
		if len(body) == 0 || !json.Valid(body) {
			common.ApiErrorMsg(c, "请求体必须是 JSON")
			return
		}
	} else if len(body) > 0 && !json.Valid(body) {
		common.ApiErrorMsg(c, "请求体必须是 JSON")
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, path, body, "application/json")
	if err != nil {
		common.ApiErrorMsg(c, "请求上游失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// proxyVoiceToolUpload forwards a multipart upload without buffering it in
// memory, so dubbing chunks of up to 64 MB pass through cheaply.
func proxyVoiceToolUpload(c *gin.Context, path string) {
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
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	// Enforce the upload cap even when the client uses chunked transfer and
	// therefore sends no Content-Length.
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxVoiceToolUpload)
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodPost, baseURL+path, body)
	if err != nil {
		common.ApiErrorMsg(c, "请求上游失败")
		return
	}
	req.ContentLength = c.Request.ContentLength
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	req.Header.Set("Accept", "application/json")
	resp, err := voiceToolTransferClient.Do(req)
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
	payload, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	writeVoiceToolJSON(c, resp.StatusCode, payload)
}

// CreateVoiceDialogue turns a multi-speaker script into speech.
func CreateVoiceDialogue(c *gin.Context) {
	proxyVoiceToolJSON(c, "/v1/dialogue", true)
}

// CreateVoiceTranscription submits audio for speech-to-text.
func CreateVoiceTranscription(c *gin.Context) {
	proxyVoiceToolUpload(c, "/v1/speech-to-text")
}

// InitVoiceDubbingUpload opens a chunked upload session.
func InitVoiceDubbingUpload(c *gin.Context) {
	proxyVoiceToolJSON(c, "/v1/aidubbing/upload/init", false)
}

// UploadVoiceDubbingChunk stores one part of a dubbing source.
func UploadVoiceDubbingChunk(c *gin.Context) {
	proxyVoiceToolUpload(c, "/v1/aidubbing/upload/chunk")
}

// CompleteVoiceDubbingUpload assembles the parts and starts dubbing.
func CompleteVoiceDubbingUpload(c *gin.Context) {
	proxyVoiceToolUpload(c, "/v1/aidubbing/upload/complete")
}

// CreateVoiceChanger converts an uploaded clip to another voice.
func CreateVoiceChanger(c *gin.Context) {
	proxyVoiceToolUpload(c, "/v1/voice-changer")
}
