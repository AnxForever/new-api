package zarklab

import (
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relay/channel"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// FreeformModels 是不绑定具体 preset 的通用模型名。
// 调用方只想「给一句提示词出一张图」时用它们，由 zark_ai 自行路由。
const (
	FreeformImageModel = "zark-image"
	FreeformVideoModel = "zark-video"
)

// syncResult 是 zark_ai / run_preset 在 wait=true 下的一次性返回。
type syncResult struct {
	Success        bool   `json:"success"`
	RunID          string `json:"run_id"`
	Response       string `json:"response"`
	Status         string `json:"status"`
	Error          string `json:"error"`
	Message        string `json:"message"`
	MediaItems     []struct {
		FileID    string `json:"file_id"`
		Filename  string `json:"filename"`
		MediaType string `json:"media_type"`
		Model     string `json:"model"`
	} `json:"media_items"`
	FileURIs []struct {
		FileID      string `json:"file_id"`
		DownloadURL string `json:"download_url"`
		MimeType    string `json:"mime_type"`
	} `json:"file_uris"`
	Usage *runUsage `json:"usage"`
}

// Adaptor 让 Zark 支持标准的 OpenAI 图片接口 /v1/images/generations。
//
// 和同包的 TaskAdaptor 是两条独立路径：TaskAdaptor 走 /v1/videos 异步提交+轮询，
// 适合要进度条的调用方；这里用 MCP 的 wait=true 一次拿到结果，让「一把 key
// 直接调标准接口」的客户端开箱即用。代价是单次请求要阻塞 40~100 秒。
type Adaptor struct {
	baseURL string
	apiKey  string
	proxy   string

	// requestedModel 记录本次请求点名的上游模型，供 DoResponse 校验
	// agent 是否真的照做。空表示没有指定。
	requestedModel string
}

func (a *Adaptor) Init(info *relaycommon.RelayInfo) {
	a.baseURL = info.ChannelBaseUrl
	a.apiKey = info.ApiKey
	a.proxy = info.ChannelSetting.Proxy
}

func (a *Adaptor) GetRequestURL(info *relaycommon.RelayInfo) (string, error) {
	return mcpURL(a.baseURL), nil
}

func (a *Adaptor) SetupRequestHeader(c *gin.Context, req *http.Header, info *relaycommon.RelayInfo) error {
	setMCPHeaders(*req, info.ApiKey)
	return nil
}

func (a *Adaptor) ConvertImageRequest(c *gin.Context, info *relaycommon.RelayInfo, request dto.ImageRequest) (any, error) {
	if request.Prompt == "" {
		return nil, fmt.Errorf("prompt is required")
	}
	// ChannelMeta 由 ImageHelper 的 InitChannelMeta 填充；这里仍做空值保护，
	// 避免调用顺序变化时以 panic 的形式暴露问题。
	model := request.Model
	if info != nil && info.ChannelMeta != nil && info.UpstreamModelName != "" {
		model = info.UpstreamModelName
	}

	// 通用模型名交给 zark_ai 自行路由；具体 preset 名走 run_preset。
	if isFreeformModel(model) {
		prompt := request.Prompt
		if upstream, ok := upstreamModelFor(model); ok {
			prompt = modelDirective(upstream) + prompt
			a.requestedModel = upstream
		}
		args := map[string]any{"prompt": prompt, "wait": true}

		fileIDs, err := a.collectInputImages(c, request)
		if err != nil {
			return nil, err
		}
		if len(fileIDs) > 0 {
			args["fileIds"] = fileIDs
		}
		return buildToolCallRequest("zark_ai", args)
	}

	contract, err := loadPresetContract(a.baseURL, a.apiKey, a.proxy, model)
	if err != nil {
		return nil, err
	}
	if need := contract.RequiredFileCount(); need > 0 {
		return nil, fmt.Errorf(
			"preset %q requires %d input image(s); use the /v1/videos task API to supply them",
			model, need)
	}
	promptField := contract.PromptField()
	if promptField == "" {
		return nil, fmt.Errorf("preset %q exposes no text parameter to carry the prompt", model)
	}

	params := contract.DefaultParams()
	params[promptField] = request.Prompt
	if request.Size != "" {
		params["aspect_ratio"] = request.Size
	}
	return buildToolCallRequest("run_preset",
		map[string]any{"presetId": model, "wait": true, "params": params})
}

func (a *Adaptor) DoRequest(c *gin.Context, info *relaycommon.RelayInfo, requestBody io.Reader) (any, error) {
	return channel.DoApiRequest(a, c, info, requestBody)
}

func (a *Adaptor) DoResponse(c *gin.Context, resp *http.Response, info *relaycommon.RelayInfo) (any, *types.NewAPIError) {
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, types.NewError(err, types.ErrorCodeReadResponseBodyFailed)
	}
	defer service.CloseResponseBodyGracefully(resp)

	var result syncResult
	if err := decodeToolResult(body, &result); err != nil {
		return nil, types.NewError(err, types.ErrorCodeBadResponseBody)
	}
	if !result.Success {
		reason := result.Error
		if reason == "" {
			reason = result.Message
		}
		if reason == "" {
			reason = "zark run did not succeed"
		}
		return nil, types.NewError(fmt.Errorf("%s", reason), types.ErrorCodeBadResponse)
	}
	if len(result.FileURIs) == 0 {
		return nil, types.NewError(
			fmt.Errorf("zark run produced no media: %s", result.Response),
			types.ErrorCodeBadResponse)
	}

	// 模型是软指定（靠 agent 配合），这里核对实际产出。
	// 不一致只告警不拦截：图已生成也已计费，丢掉对调用方更糟。
	if a.requestedModel != "" {
		for _, m := range result.MediaItems {
			if m.Model != "" && !modelMatches(a.requestedModel, m.Model) {
				common.SysError(fmt.Sprintf(
					"zarklab model directive ignored: requested=%s actual=%s run=%s",
					a.requestedModel, m.Model, result.RunID))
			}
		}
	}

	imageResp := dto.ImageResponse{Created: time.Now().Unix()}
	for _, f := range result.FileURIs {
		imageResp.Data = append(imageResp.Data, dto.ImageData{Url: f.DownloadURL})
	}
	payload, err := common.Marshal(imageResp)
	if err != nil {
		return nil, types.NewError(err, types.ErrorCodeBadResponseBody)
	}
	c.Writer.Header().Set("Content-Type", "application/json")
	c.Writer.WriteHeader(http.StatusOK)
	if _, err := c.Writer.Write(payload); err != nil {
		return nil, types.NewError(err, types.ErrorCodeBadResponseBody)
	}

	// 图片按模型价格计费，不走 token，与 replicate 等图片适配器保持一致。
	return &dto.Usage{}, nil
}

// collectInputImages 把调用方给的图片喂进 Zark 的文件空间，返回可用的 file id。
// 支持两条路：multipart 上传的原始文件（OpenAI /v1/images/edits 的标准形态），
// 以及 JSON 里给的公网图片 URL（脚本调用更省事）。
func (a *Adaptor) collectInputImages(c *gin.Context, request dto.ImageRequest) ([]string, error) {
	if c == nil {
		return nil, nil
	}

	// 路径一：multipart 文件。字段名兼容 OpenAI 的 image / image[]。
	if form := c.Request.MultipartForm; form != nil {
		var ids []string
		for _, field := range []string{"image", "image[]"} {
			for _, fh := range form.File[field] {
				f, err := fh.Open()
				if err != nil {
					return nil, fmt.Errorf("open uploaded image failed: %w", err)
				}
				data, err := io.ReadAll(f)
				closeErr := f.Close()
				if err != nil {
					return nil, fmt.Errorf("read uploaded image failed: %w", err)
				}
				if closeErr != nil {
					return nil, closeErr
				}
				id, err := uploadImageBytes(a.baseURL, a.apiKey, a.proxy,
					fh.Filename, fh.Header.Get("Content-Type"), data)
				if err != nil {
					return nil, err
				}
				ids = append(ids, id)
			}
		}
		if len(ids) > 0 {
			return ids, nil
		}
	}

	// 路径二：JSON 里的图片 URL 数组。
	if len(request.Images) == 0 {
		return nil, nil
	}
	var urls []string
	if err := common.Unmarshal(request.Images, &urls); err != nil {
		return nil, fmt.Errorf("images must be an array of public URLs: %w", err)
	}
	var ids []string
	for _, u := range urls {
		if u == "" {
			continue
		}
		id, err := importImageURL(a.baseURL, a.apiKey, a.proxy, u)
		if err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func (a *Adaptor) GetModelList() []string {
	return append(SupportedPresets(), FreeformModelNames()...)
}

func (a *Adaptor) GetChannelName() string {
	return "zarklab"
}

// buildToolCallRequest 返回一个可被 new-api 直接 marshal 的 JSON-RPC 请求体。
func buildToolCallRequest(tool string, args map[string]any) (any, error) {
	return rpcRequest{
		JSONRPC: "2.0",
		ID:      rpcSeq.Add(1),
		Method:  "tools/call",
		Params:  toolCallParams{Name: tool, Arguments: args},
	}, nil
}

// ── 以下协议 Zark 不支持，明确报错好过让调用方拿到莫名其妙的上游 404 ──

func (a *Adaptor) ConvertOpenAIRequest(c *gin.Context, info *relaycommon.RelayInfo, request *dto.GeneralOpenAIRequest) (any, error) {
	return nil, errUnsupported("chat completions")
}

func (a *Adaptor) ConvertRerankRequest(c *gin.Context, relayMode int, request dto.RerankRequest) (any, error) {
	return nil, errUnsupported("rerank")
}

func (a *Adaptor) ConvertEmbeddingRequest(c *gin.Context, info *relaycommon.RelayInfo, request dto.EmbeddingRequest) (any, error) {
	return nil, errUnsupported("embeddings")
}

func (a *Adaptor) ConvertAudioRequest(c *gin.Context, info *relaycommon.RelayInfo, request dto.AudioRequest) (io.Reader, error) {
	return nil, errUnsupported("audio")
}

func (a *Adaptor) ConvertOpenAIResponsesRequest(c *gin.Context, info *relaycommon.RelayInfo, request dto.OpenAIResponsesRequest) (any, error) {
	return nil, errUnsupported("responses")
}

func (a *Adaptor) ConvertClaudeRequest(c *gin.Context, info *relaycommon.RelayInfo, request *dto.ClaudeRequest) (any, error) {
	return nil, errUnsupported("claude messages")
}

func (a *Adaptor) ConvertGeminiRequest(c *gin.Context, info *relaycommon.RelayInfo, request *dto.GeminiChatRequest) (any, error) {
	return nil, errUnsupported("gemini")
}

func errUnsupported(what string) error {
	return fmt.Errorf("zark lab only supports image/video generation; %s is not available on this channel", what)
}
