package controller

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
)

const (
	vibiJobPlatform        = constant.TaskPlatform("vibi")
	vibiJobDefaultPage     = 0
	vibiJobDefaultSize     = 20
	vibiJobMaximumPage     = 1_000_000
	vibiJobMaximumPageSize = 100
)

var vibiJobKinds = map[string]string{
	"tts":           "tts",
	"dialogue":      "dialogue",
	"stt":           "stt",
	"changer":       "changer",
	"voice-changer": "changer",
	"voice_changer": "changer",
	"dubbing":       "dubbing",
}

var (
	vibiUpstreamTaskIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	vibiDubbingAdapterID      = regexp.MustCompile(`^[a-f0-9]{32}$`)
)

// VibiJobList returns only this session's local Vibi task records. It does not
// proxy the shared Vibi account's task-history endpoints.
func VibiJobList(c *gin.Context) {
	page, pageSize, ok := parseVibiJobPage(c)
	if !ok {
		return
	}
	kind := strings.ToLower(strings.TrimSpace(c.Query("kind")))
	action, kindOK := vibiJobKinds[kind]
	if kind != "" && !kindOK {
		common.ApiErrorStatus(c, http.StatusBadRequest, fmt.Errorf("unsupported voice task kind"))
		return
	}
	status := strings.ToUpper(strings.TrimSpace(c.Query("status")))
	if !validVibiTaskStatusFilter(status) {
		common.ApiErrorStatus(c, http.StatusBadRequest, fmt.Errorf("unsupported voice task status"))
		return
	}
	filters := model.SyncTaskQueryParams{Platform: vibiJobPlatform, Action: action, Status: status}
	userID := c.GetInt("id")
	tasks := model.TaskGetAllUserTask(userID, page*pageSize, pageSize, filters)
	total := int(model.TaskCountAllUserTask(userID, filters))
	jobs := make([]vibiUserJob, 0, len(tasks))
	for _, task := range tasks {
		if job, ok := makeVibiUserJob(task); ok {
			jobs = append(jobs, job)
		}
	}
	common.ApiSuccess(c, gin.H{
		"tasks":     jobs,
		"page":      page,
		"page_size": pageSize,
		"total":     total,
		"has_more":  (page+1)*pageSize < total,
	})
}

// VibiJobDetail deliberately uses the task table's owner-constrained lookup,
// so another user's public task ID and a non-Vibi task are indistinguishable.
func VibiJobDetail(c *gin.Context) {
	taskID := strings.TrimSpace(c.Param("task_id"))
	if taskID == "" || len(taskID) > 191 {
		writeVibiJobNotFound(c)
		return
	}
	task, exists, err := model.GetByTaskId(c.GetInt("id"), taskID)
	if err != nil {
		common.ApiErrorStatus(c, http.StatusInternalServerError, fmt.Errorf("failed to query voice task"))
		return
	}
	if !exists || task.Platform != vibiJobPlatform {
		writeVibiJobNotFound(c)
		return
	}
	job, ok := makeVibiUserJob(task)
	if !ok {
		writeVibiJobNotFound(c)
		return
	}
	common.ApiSuccess(c, job)
}

// DeleteVibiJob deletes an upstream task only after the authenticated caller
// owns a terminal local task and its private, pinned Vibi metadata resolves to
// the private loopback adapter. A failed upstream delete keeps the local task
// and its billing record intact.
func DeleteVibiJob(c *gin.Context) {
	taskID := strings.TrimSpace(c.Param("task_id"))
	if taskID == "" || len(taskID) > 191 {
		writeVibiJobNotFound(c)
		return
	}
	userID := c.GetInt("id")
	task, exists, err := model.GetByTaskId(userID, taskID)
	if err != nil {
		common.ApiErrorStatus(c, http.StatusInternalServerError, fmt.Errorf("failed to query voice task"))
		return
	}
	if !exists || task.Platform != vibiJobPlatform {
		writeVibiJobNotFound(c)
		return
	}
	if task.Status != model.TaskStatusFailure && task.Status != model.TaskStatusSuccess {
		common.ApiErrorStatus(c, http.StatusConflict, fmt.Errorf("only terminal voice tasks may be deleted"))
		return
	}
	if err = deleteVibiUpstreamTask(c, task); err != nil {
		status := http.StatusBadGateway
		if err == errVibiUpstreamMetadataUnavailable {
			status = http.StatusConflict
		} else if err == errVibiLoopbackChannelUnavailable {
			status = http.StatusServiceUnavailable
		}
		common.ApiErrorStatus(c, status, fmt.Errorf("upstream task could not be safely deleted; the local task was retained"))
		return
	}
	result := model.DB.Where(
		"id = ? AND task_id = ? AND user_id = ? AND platform = ? AND status IN ?",
		task.ID, taskID, userID, vibiJobPlatform,
		[]model.TaskStatus{model.TaskStatusFailure, model.TaskStatusSuccess},
	).Delete(&model.Task{})
	if result.Error != nil {
		common.ApiErrorStatus(c, http.StatusInternalServerError, fmt.Errorf("failed to delete voice task"))
		return
	}
	if result.RowsAffected != 1 {
		writeVibiJobNotFound(c)
		return
	}
	common.ApiSuccess(c, gin.H{"task_id": taskID, "deleted": true})
}

var (
	errVibiUpstreamMetadataUnavailable = errors.New("private Vibi task deletion metadata is unavailable")
	errVibiLoopbackChannelUnavailable  = errors.New("private Vibi adapter channel is unavailable")
)

const vibiAdapterBaseURLEnv = "VIBI_ADAPTER_BASE_URL"

func deleteVibiUpstreamTask(c *gin.Context, task *model.Task) error {
	if task == nil || task.Platform != vibiJobPlatform || task.ChannelId <= 0 ||
		task.PrivateData.Execution == nil || task.PrivateData.Execution.TaskPlugin == nil ||
		task.PrivateData.Execution.TaskPlugin.Key != "vibi" {
		return errVibiUpstreamMetadataUnavailable
	}

	path := ""
	switch strings.ToLower(strings.TrimSpace(task.Action)) {
	case "tts", "dialogue":
		path = vibiUpstreamHistoryDeletePath("/v1/history/", task.PrivateData.UpstreamTaskID)
	case "stt":
		path = vibiUpstreamHistoryDeletePath("/v1/speech-to-text/", task.PrivateData.UpstreamTaskID)
	case "changer", "voice-changer", "voice_changer":
		path = vibiUpstreamHistoryDeletePath("/v1/voice-changer/history/", task.PrivateData.UpstreamTaskID)
	case "dubbing":
		var state struct {
			AdapterJobID string `json:"dubbing_adapter_job_id"`
		}
		if len(task.PrivateData.PluginState) == 0 || common.Unmarshal(task.PrivateData.PluginState, &state) != nil || !vibiDubbingAdapterID.MatchString(state.AdapterJobID) {
			return errVibiUpstreamMetadataUnavailable
		}
		path = "/v1/voice-jobs/dubbing/" + state.AdapterJobID
	default:
		return errVibiUpstreamMetadataUnavailable
	}
	if path == "" {
		return errVibiUpstreamMetadataUnavailable
	}

	channel, err := model.GetChannelById(task.ChannelId, true)
	if err != nil || !isPrivateVibiAdapterChannel(channel) {
		return errVibiLoopbackChannelUnavailable
	}
	status, _, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodDelete, path, nil, "")
	if err != nil {
		return err
	}
	if (status >= 200 && status < 300) || status == http.StatusNotFound {
		return nil
	}
	return fmt.Errorf("private adapter returned HTTP %d", status)
}

func vibiUpstreamHistoryDeletePath(prefix string, upstreamTaskID string) string {
	if !vibiUpstreamTaskIDPattern.MatchString(upstreamTaskID) {
		return ""
	}
	return prefix + url.PathEscape(upstreamTaskID)
}

func isPrivateVibiAdapterChannel(channel *model.Channel) bool {
	if channel == nil || channel.Type != constant.ChannelTypeTaskPlugin {
		return false
	}
	expectedBaseURL := strings.TrimSpace(os.Getenv(vibiAdapterBaseURLEnv))
	if expectedBaseURL == "" {
		expectedBaseURL = "http://127.0.0.1:8090"
	}
	if channel.GetBaseURL() != expectedBaseURL {
		return false
	}
	baseURL, err := url.Parse(expectedBaseURL)
	if err != nil || baseURL.Scheme != "http" || baseURL.Host == "" || baseURL.User != nil ||
		baseURL.Path != "" || baseURL.RawPath != "" || baseURL.RawQuery != "" || baseURL.Fragment != "" || baseURL.Opaque != "" || baseURL.Port() == "" {
		return false
	}
	ip := net.ParseIP(baseURL.Hostname())
	if ip == nil || !ip.IsLoopback() {
		return false
	}
	if channel.Setting == nil {
		return false
	}
	var settings struct {
		TaskPluginKey string `json:"task_plugin_key"`
	}
	if common.Unmarshal([]byte(*channel.Setting), &settings) != nil || settings.TaskPluginKey != "vibi" {
		return false
	}
	keys := channel.GetKeys()
	return len(keys) == 1 && strings.TrimSpace(keys[0]) != ""
}

type vibiUserJob struct {
	ID        string             `json:"id"`
	TaskID    string             `json:"task_id"`
	Kind      string             `json:"kind"`
	Model     string             `json:"model,omitempty"`
	Status    string             `json:"status"`
	Progress  int                `json:"progress"`
	CreatedAt string             `json:"created_at"`
	Error     string             `json:"error,omitempty"`
	Quota     int                `json:"quota"`
	Result    *vibiUserJobResult `json:"result,omitempty"`
}

type vibiUserJobResult struct {
	Text           string `json:"text,omitempty"`
	TextTruncated  bool   `json:"text_truncated,omitempty"`
	FileName       string `json:"file_name,omitempty"`
	SourceLanguage string `json:"source_language,omitempty"`
	TargetLanguage string `json:"target_language,omitempty"`
	AudioPresent   bool   `json:"audio_present"`
	SRTPresent     bool   `json:"srt_present"`
}

func makeVibiUserJob(task *model.Task) (vibiUserJob, bool) {
	if task == nil || task.Platform != vibiJobPlatform {
		return vibiUserJob{}, false
	}
	kind, ok := vibiTaskKindFromAction(task.Action)
	if !ok {
		return vibiUserJob{}, false
	}
	progress := 0
	if strings.HasSuffix(task.Progress, "%") {
		if value, err := strconv.Atoi(strings.TrimSuffix(task.Progress, "%")); err == nil && value >= 0 && value <= 100 {
			progress = value
		}
	}
	status := vibiUserJobStatus(task.Status)
	job := vibiUserJob{
		ID: task.TaskID, TaskID: task.TaskID, Kind: kind,
		Model: task.Properties.UpstreamModelName, Status: status,
		Progress: progress, Quota: task.Quota,
		CreatedAt: time.Unix(vibiUserJobCreatedAt(task), 0).UTC().Format(time.RFC3339),
	}
	if len(task.Data) > 0 {
		var payload struct {
			Kind           string `json:"kind"`
			Text           string `json:"text"`
			TextTruncated  bool   `json:"text_truncated"`
			ModelID        string `json:"model_id"`
			Error          string `json:"error"`
			AudioPresent   bool   `json:"audio_present"`
			SRTPresent     bool   `json:"srt_present"`
			FileName       string `json:"file_name"`
			SourceLanguage string `json:"source_language"`
			TargetLanguage string `json:"target_language"`
			Result         struct {
				Text  string `json:"text"`
				Turns []struct {
					SpeakerID string `json:"speaker_id"`
					Text      string `json:"text"`
				} `json:"turns"`
			} `json:"result"`
		}
		if common.Unmarshal(task.Data, &payload) == nil {
			if payload.Kind != "" && payload.Kind != kind {
				return vibiUserJob{}, false
			}
			if payload.ModelID != "" {
				job.Model = payload.ModelID
			}
			if status == "failed" {
				job.Error = sanitizeVibiJobError(payload.Error)
			}
			text := payload.Text
			if text == "" {
				text = payload.Result.Text
			}
			if text == "" && len(payload.Result.Turns) > 0 {
				var turns []string
				for _, turn := range payload.Result.Turns {
					turnText := strings.TrimSpace(turn.Text)
					if turnText == "" {
						continue
					}
					if speaker := strings.TrimSpace(turn.SpeakerID); speaker != "" {
						turnText = speaker + ": " + turnText
					}
					turns = append(turns, turnText)
				}
				text = strings.Join(turns, "\n")
			}
			text = boundVibiJobText(text)
			if text != "" || payload.TextTruncated || payload.AudioPresent || payload.SRTPresent || payload.FileName != "" || payload.SourceLanguage != "" || payload.TargetLanguage != "" {
				job.Result = &vibiUserJobResult{
					Text:           text,
					TextTruncated:  payload.TextTruncated,
					FileName:       boundVibiJobText(payload.FileName),
					SourceLanguage: boundVibiJobText(payload.SourceLanguage),
					TargetLanguage: boundVibiJobText(payload.TargetLanguage),
					AudioPresent:   payload.AudioPresent,
					SRTPresent:     payload.SRTPresent,
				}
			}
		}
	}
	if status == "failed" && job.Error == "" {
		job.Error = sanitizeVibiJobError(task.FailReason)
	}
	return job, true
}

func boundVibiJobText(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	if len(value) > 4000 {
		value = value[:4000]
	}
	return value
}

func sanitizeVibiJobError(value string) string {
	value = boundVibiJobText(value)
	if value == "" {
		return ""
	}
	// Upstream errors are not a public API surface. Drop any URL-bearing or
	// credential-like message rather than leaking supplier hosts or secrets.
	lower := strings.ToLower(value)
	for _, marker := range []string{"http://", "https://", "api_key", "apikey", "authorization", "upstream_task_id", "supplier_task_id", "xi-api-key", "bearer "} {
		if strings.Contains(lower, marker) {
			return ""
		}
	}
	return value
}

func vibiTaskKindFromAction(action string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "tts":
		return "tts", true
	case "dialogue":
		return "dialogue", true
	case "stt":
		return "stt", true
	case "changer", "voice-changer", "voice_changer":
		return "changer", true
	case "dubbing":
		return "dubbing", true
	default:
		return "", false
	}
}

func vibiUserJobStatus(status model.TaskStatus) string {
	switch status {
	case model.TaskStatusNotStart, model.TaskStatusQueued, model.TaskStatusSubmitted:
		return "pending"
	case model.TaskStatusInProgress:
		return "processing"
	case model.TaskStatusSuccess:
		return "completed"
	case model.TaskStatusFailure:
		return "failed"
	default:
		return "unknown"
	}
}

func vibiUserJobCreatedAt(task *model.Task) int64 {
	if task.CreatedAt > 0 {
		return task.CreatedAt
	}
	return task.SubmitTime
}

func validVibiTaskStatusFilter(status string) bool {
	switch status {
	case "", "NOT_START", "QUEUED", "SUBMITTED", "IN_PROGRESS", "SUCCESS", "FAILURE":
		return true
	default:
		return false
	}
}

func parseVibiJobPage(c *gin.Context) (int, int, bool) {
	page := 0
	if value := strings.TrimSpace(c.Query("page")); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 0 || parsed > vibiJobMaximumPage {
			common.ApiErrorMsg(c, "page must be an integer between 0 and 1000000")
			return 0, 0, false
		}
		page = parsed
	}
	pageSize := vibiJobDefaultSize
	if value := strings.TrimSpace(c.Query("page_size")); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 1 || parsed > vibiJobMaximumPageSize {
			common.ApiErrorMsg(c, "page_size must be an integer between 1 and 100")
			return 0, 0, false
		}
		pageSize = parsed
	}
	return page, pageSize, true
}

func writeVibiJobNotFound(c *gin.Context) {
	c.AbortWithStatusJSON(http.StatusNotFound, gin.H{"success": false, "message": "task not found"})
}
