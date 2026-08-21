package zarklab

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	taskdto "github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relay/channel"
	taskcommon "github.com/QuantumNous/new-api/relay/channel/task/taskcommon"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
	"github.com/pkg/errors"
)

// ============================
// 上游响应结构
// ============================

// submitResult 是 run_preset 以 wait=false 提交后的返回。
type submitResult struct {
	Success bool   `json:"success"`
	RunID   string `json:"run_id"`
	Status  string `json:"status"`
	Message string `json:"message"`
}

// pollResult 是 get_run_status 的返回，外加 FetchTask 补充的产物直链。
type pollResult struct {
	Success          bool      `json:"success"`
	RunID            string    `json:"run_id"`
	Status           string    `json:"status"`
	Phase            string    `json:"phase"`
	Message          string    `json:"message"`
	Error            string    `json:"error"`
	GeneratedFileIDs []string  `json:"generated_file_ids"`
	Usage            *runUsage `json:"usage"`

	// ResolvedURL 由 FetchTask 在任务完成后额外调用 get_file 填入，
	// 因为 get_run_status 只给 file id，不给直链。
	ResolvedURL string `json:"resolved_url,omitempty"`
}

type runUsage struct {
	CreditsUsed float64 `json:"credits_used"`
	BillingMode string  `json:"billing_mode"`
	Tier        string  `json:"tier"`
}

type fileResult struct {
	Success bool `json:"success"`
	FileURI struct {
		FileID      string `json:"file_id"`
		DownloadURL string `json:"download_url"`
	} `json:"file_uri"`
}

// ============================
// 适配器
// ============================

type TaskAdaptor struct {
	taskcommon.BaseBilling
	ChannelType int
	baseURL     string
	apiKey      string
	proxy       string
}

func (a *TaskAdaptor) Init(info *relaycommon.RelayInfo) {
	a.ChannelType = info.ChannelType
	a.baseURL = info.ChannelBaseUrl
	a.apiKey = info.ApiKey
	a.proxy = info.ChannelSetting.Proxy
}

func (a *TaskAdaptor) ValidateRequestAndSetAction(c *gin.Context, info *relaycommon.RelayInfo) *taskdto.TaskError {
	if err := relaycommon.ValidateBasicTaskRequest(c, info, constant.TaskActionGenerate); err != nil {
		return err
	}
	req, err := relaycommon.GetTaskRequest(c)
	if err != nil {
		return service.TaskErrorWrapper(err, "get_task_request_failed", http.StatusBadRequest)
	}
	if req.Prompt == "" {
		return service.TaskErrorWrapperLocal(
			errors.New("prompt is required"), "prompt_required", http.StatusBadRequest)
	}
	info.Action = constant.TaskActionGenerate
	return nil
}

func (a *TaskAdaptor) BuildRequestURL(info *relaycommon.RelayInfo) (string, error) {
	return mcpURL(a.baseURL), nil
}

func (a *TaskAdaptor) BuildRequestHeader(c *gin.Context, req *http.Request, info *relaycommon.RelayInfo) error {
	setMCPHeaders(req.Header, info.ApiKey)
	return nil
}

func (a *TaskAdaptor) BuildRequestBody(c *gin.Context, info *relaycommon.RelayInfo) (io.Reader, error) {
	v, exists := c.Get("task_request")
	if !exists {
		return nil, errors.New("request not found in context")
	}
	req := v.(relaycommon.TaskSubmitReq)

	presetID := taskcommon.DefaultString(info.UpstreamModelName, info.OriginModelName)
	contract, err := loadPresetContract(a.baseURL, a.apiKey, a.proxy, presetID)
	if err != nil {
		return nil, err
	}

	if need := contract.RequiredFileCount(); need > len(req.Images) {
		return nil, fmt.Errorf(
			"preset %q requires at least %d input image(s), got %d", presetID, need, len(req.Images))
	}

	promptField := contract.PromptField()
	if promptField == "" {
		return nil, fmt.Errorf("preset %q exposes no text parameter to carry the prompt", presetID)
	}

	params := contract.DefaultParams()
	params[promptField] = req.Prompt
	if req.Size != "" {
		params["aspect_ratio"] = req.Size
	}
	if req.Duration > 0 {
		params["duration"] = req.Duration
	}
	// metadata 里的同名键覆盖上面的默认值，让调用方能微调 preset 参数。
	if err := taskcommon.UnmarshalMetadata(req.Metadata, &params); err != nil {
		return nil, errors.Wrap(err, "unmarshal metadata failed")
	}

	args := map[string]any{
		"presetId": presetID,
		"wait":     false,
		"params":   params,
	}
	if len(req.Images) > 0 {
		args["inputs"] = buildInputs(contract, req.Images)
	}

	body, err := buildToolCallBody("run_preset", args)
	if err != nil {
		return nil, err
	}
	return bytes.NewReader(body), nil
}

func (a *TaskAdaptor) DoRequest(c *gin.Context, info *relaycommon.RelayInfo, requestBody io.Reader) (*http.Response, error) {
	return channel.DoTaskApiRequest(a, c, info, requestBody)
}

func (a *TaskAdaptor) DoResponse(c *gin.Context, resp *http.Response, info *relaycommon.RelayInfo) (taskID string, taskData []byte, taskErr *taskdto.TaskError) {
	responseBody, err := io.ReadAll(resp.Body)
	if err != nil {
		taskErr = service.TaskErrorWrapper(err, "read_response_body_failed", http.StatusInternalServerError)
		return
	}

	var submitted submitResult
	if err := decodeToolResult(responseBody, &submitted); err != nil {
		taskErr = service.TaskErrorWrapper(err, "unmarshal_response_failed", http.StatusInternalServerError)
		return
	}
	if !submitted.Success || submitted.RunID == "" {
		reason := taskcommon.DefaultString(submitted.Message, "run_preset did not return a run id")
		taskErr = service.TaskErrorWrapperLocal(errors.New(reason), "task_failed", http.StatusBadRequest)
		return
	}

	ov := dto.NewOpenAIVideo()
	ov.ID = info.PublicTaskID
	ov.TaskID = info.PublicTaskID
	ov.CreatedAt = time.Now().Unix()
	ov.Model = info.OriginModelName
	c.JSON(http.StatusOK, ov)
	return submitted.RunID, responseBody, nil
}

// FetchTask 轮询一次运行状态。任务完成后额外解析产物直链，
// 因为 get_run_status 只返回 file id，而 ParseTaskResult 拿不到凭据再发请求。
func (a *TaskAdaptor) FetchTask(baseUrl, key string, body map[string]any, proxy string) (*http.Response, error) {
	runID, ok := body["task_id"].(string)
	if !ok || runID == "" {
		return nil, errors.New("invalid task_id")
	}

	var poll pollResult
	if err := callTool(baseUrl, key, proxy, "get_run_status",
		map[string]any{"runId": runID}, &poll); err != nil {
		return nil, err
	}

	if poll.Status == "complete" && len(poll.GeneratedFileIDs) > 0 {
		var f fileResult
		if err := callTool(baseUrl, key, proxy, "get_file",
			map[string]any{"fileId": poll.GeneratedFileIDs[0]}, &f); err == nil {
			poll.ResolvedURL = f.FileURI.DownloadURL
		}
	}

	merged, err := common.Marshal(poll)
	if err != nil {
		return nil, err
	}
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(bytes.NewReader(merged)),
	}, nil
}

func (a *TaskAdaptor) ParseTaskResult(respBody []byte) (*relaycommon.TaskInfo, error) {
	var poll pollResult
	if err := common.Unmarshal(respBody, &poll); err != nil {
		return nil, errors.Wrap(err, "failed to unmarshal response body")
	}

	taskInfo := &relaycommon.TaskInfo{TaskID: poll.RunID}
	switch poll.Status {
	case "starting", "queued", "pending":
		taskInfo.Status = model.TaskStatusSubmitted
		taskInfo.Progress = taskcommon.ProgressSubmitted
	case "running", "reviewing":
		taskInfo.Status = model.TaskStatusInProgress
		taskInfo.Progress = taskcommon.ProgressInProgress
	case "complete":
		taskInfo.Status = model.TaskStatusSuccess
		taskInfo.Progress = taskcommon.ProgressComplete
		taskInfo.Url = poll.ResolvedURL
	case "failed", "cancelled", "error":
		taskInfo.Status = model.TaskStatusFailure
		taskInfo.Reason = taskcommon.DefaultString(poll.Error, poll.Message)
	default:
		return nil, fmt.Errorf("unknown run status: %s", poll.Status)
	}
	return taskInfo, nil
}

// AdjustBillingOnComplete 按上游回报的实际消耗结算。
//
// Zark 的 credits 有两套单位：preset 契约里的 default_credits / quote_preset 的
// estimated_credits 是 UI 计价单位，而 API tier 实际扣费约为其 1/1000
// （实测 comic_style 报价 59，实扣 0.05875）。这个比例上游没有文档，所以
// 预扣走 new-api 自己配置的模型价格，这里用真实 credits_used 结算差额。
//
// 注意：给模型配了「按次价格」(ModelPrice) 时，controller/relay.go 会把任务标记为
// PerCallBilling，service/task_polling.go 随即跳过差额结算——本方法不会被调用，
// 最终扣费就等于按次价格。只有改用倍率计价时这里才会生效。
// 按次价与实扣的偏差很小（$0.059 vs $0.05875，约 0.4%），所以默认按次即可。
func (a *TaskAdaptor) AdjustBillingOnComplete(task *model.Task, taskResult *relaycommon.TaskInfo) int {
	if task == nil || len(task.Data) == 0 {
		return 0
	}
	var poll pollResult
	if err := common.Unmarshal(task.Data, &poll); err != nil {
		return 0
	}
	// 上游有两个终态 phase：complete 会带 usage，finish 实测回传全零。
	// 拿不到真实消耗时保持预扣不变，不要按 0 结算。
	if poll.Usage == nil || poll.Usage.CreditsUsed <= 0 {
		return 0
	}
	quota, clamp := common.QuotaFromFloatChecked(poll.Usage.CreditsUsed * common.QuotaPerUnit)
	if clamp != nil {
		common.SysError(fmt.Sprintf(
			"zarklab task %s quota saturated: credits_used=%v", task.TaskID, poll.Usage.CreditsUsed))
	}
	return quota
}

func (a *TaskAdaptor) GetModelList() []string {
	return SupportedPresets()
}

func (a *TaskAdaptor) GetChannelName() string {
	return "zarklab"
}

// ConvertToOpenAIVideo 供 GET /v1/videos/{id} 使用。
// relay_task.go 只对实现了 channel.OpenAIVideoConverter 的适配器走 OpenAI Video 格式，
// 没实现就直接返回 not_implemented。
func (a *TaskAdaptor) ConvertToOpenAIVideo(originTask *model.Task) ([]byte, error) {
	var poll pollResult
	if err := common.Unmarshal(originTask.Data, &poll); err != nil {
		return nil, errors.Wrap(err, "unmarshal zarklab task data failed")
	}

	openAIVideo := dto.NewOpenAIVideo()
	openAIVideo.ID = originTask.TaskID
	openAIVideo.Status = originTask.Status.ToVideoStatus()
	openAIVideo.SetProgressStr(originTask.Progress)
	openAIVideo.CreatedAt = originTask.CreatedAt
	openAIVideo.CompletedAt = originTask.UpdatedAt

	if poll.ResolvedURL != "" {
		openAIVideo.SetMetadata("url", poll.ResolvedURL)
	}
	if reason := taskcommon.DefaultString(poll.Error, poll.Message); reason != "" &&
		originTask.Status == model.TaskStatusFailure {
		openAIVideo.Error = &dto.OpenAIVideoError{Message: reason, Code: poll.Status}
	}
	return common.Marshal(openAIVideo)
}

// buildInputs 把调用方给的图片 URL 按契约的第一个输入槽位填进去。
// Zark 的 inputs 是具名槽位，不是位置参数。
func buildInputs(contract *presetContract, images []string) map[string]any {
	if len(contract.Inputs) == 0 {
		return nil
	}
	slot := contract.Inputs[0]
	limit := len(images)
	if slot.Max > 0 && limit > slot.Max {
		limit = slot.Max
	}
	return map[string]any{slot.ID: images[:limit]}
}
