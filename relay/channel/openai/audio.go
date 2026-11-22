package openai

import (
	"bytes"
	"errors"
	"io"
	"math"
	"net/http"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

func OpenaiTTSHandler(c *gin.Context, resp *http.Response, info *relaycommon.RelayInfo) (*dto.Usage, *types.NewAPIError) {
	defer service.CloseResponseBodyGracefully(resp)
	usage := &dto.Usage{}
	usage.PromptTokens = info.GetEstimatePromptTokens()
	usage.TotalTokens = info.GetEstimatePromptTokens()

	var bodyBytes []byte
	chunkedStream := false
	if !info.IsStream {
		common.SetContextKey(c, constant.ContextKeyLocalCountTokens, true)
		var err error
		bodyBytes, err = io.ReadAll(resp.Body)
		if err != nil {
			// A caller abort does not prove that generation was cancelled upstream.
			// Preserve existing usage accounting without replaying or reporting 200.
			if c.Request.Context().Err() != nil {
				c.Status(499)
				return usage, nil
			}
			logger.LogError(c, common.LogText("failed to read TTS response body: %v", err))
			return nil, types.NewOpenAIError(errors.New("语音结果没有接收完整，系统已停止自动重试。请稍后查看记录，避免连续重复生成"), types.ErrorCodeReadResponseBodyFailed, http.StatusBadGateway, types.ErrOptionWithSkipRetry())
		}
		if len(bodyBytes) == 0 {
			return nil, types.NewOpenAIError(errors.New("本次没有收到语音文件，系统已停止自动重试。请稍后查看记录，避免连续重复生成"), types.ErrorCodeEmptyResponse, http.StatusBadGateway, types.ErrOptionWithSkipRetry())
		}
	} else if audioReq, ok := info.Request.(*dto.AudioRequest); ok && audioReq.StreamFormat == "chunked" {
		// The speech adapter's official route answers chunked mp3; pipe it
		// through while it renders instead of buffering the whole run.
		chunkedStream = true
	}
	if chunkedStream {
		return openaiTTSChunkedStream(c, resp, usage)
	}
	for k, v := range resp.Header {
		if !service.ShouldCopyUpstreamHeader(c, k, v) {
			continue
		}
		c.Writer.Header().Set(k, v[0])
	}
	c.Writer.WriteHeader(resp.StatusCode)

	if info.IsStream {
		helper.StreamScannerHandler(c, resp, info, func(data string, sr *helper.StreamResult) {
			if service.SundaySearch(data, "usage") {
				var simpleResponse dto.SimpleResponse
				if err := common.Unmarshal([]byte(data), &simpleResponse); err != nil {
					logger.LogError(c, err.Error())
					sr.Error(err)
				} else if simpleResponse.Usage.TotalTokens != 0 {
					usage.PromptTokens = simpleResponse.Usage.InputTokens
					usage.CompletionTokens = simpleResponse.OutputTokens
					usage.TotalTokens = simpleResponse.TotalTokens
				}
			}
			if err := helper.StringData(c, data); err != nil {
				sr.Error(err)
			}
		})
	} else {
		// Audio was fully generated even if the client disconnects while receiving it.
		c.Writer.WriteHeaderNow()
		_, err := c.Writer.Write(bodyBytes)
		if err != nil {
			logger.LogError(c, common.LogText("failed to write TTS response: %v", err))
		}

		// 计算音频时长并更新 usage
		audioFormat := "mp3" // 默认格式
		if audioReq, ok := info.Request.(*dto.AudioRequest); ok && audioReq.ResponseFormat != "" {
			audioFormat = audioReq.ResponseFormat
		}

		var duration float64
		var durationErr error

		if audioFormat == "pcm" {
			// PCM 格式没有文件头，根据 OpenAI TTS 的 PCM 参数计算时长
			// 采样率: 24000 Hz, 位深度: 16-bit (2 bytes), 声道数: 1
			const sampleRate = 24000
			const bytesPerSample = 2
			const channels = 1
			duration = float64(len(bodyBytes)) / float64(sampleRate*bytesPerSample*channels)
		} else {
			ext := "." + audioFormat
			reader := bytes.NewReader(bodyBytes)
			duration, durationErr = common.GetAudioDuration(c.Request.Context(), reader, ext)
		}

		usage.PromptTokensDetails.TextTokens = usage.PromptTokens

		if durationErr != nil {
			logger.LogWarn(c, common.LogText("failed to get audio duration: %v", durationErr))
			// 如果无法获取时长，则设置保底的 CompletionTokens，根据body大小计算
			sizeInKB := float64(len(bodyBytes)) / 1000.0
			estimatedTokens := int(math.Ceil(sizeInKB)) // 粗略估算每KB约等于1 token
			usage.CompletionTokens = estimatedTokens
			usage.CompletionTokenDetails.AudioTokens = estimatedTokens
		} else if duration > 0 {
			// 计算 token: ceil(duration) / 60.0 * 1000，即每分钟 1000 tokens。
			// duration 解析自上游返回的音频元数据，饱和转换防止 int 回绕。
			completionTokens := common.QuotaRound(math.Ceil(duration) / 60.0 * 1000)
			usage.CompletionTokens = completionTokens
			usage.CompletionTokenDetails.AudioTokens = completionTokens
		}
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}

	return usage, nil
}

// officialMp3BytesPerSecond is the wire format the speech adapter pins for
// official synthesis: mp3_44100_128, i.e. 128 kbit/s.
const officialMp3BytesPerSecond = 16000.0

// openaiTTSChunkedStream pipes chunked audio from the upstream to the caller
// while it renders. The status line is only committed after the first
// upstream byte, so a failure before that lands in the normal error and
// retry path; once headers are out, a failure can only be an honest
// truncation. The caller may still hang up mid-stream — the audio was
// generated upstream either way, so what was served is what settles.
func openaiTTSChunkedStream(c *gin.Context, resp *http.Response, usage *dto.Usage) (*dto.Usage, *types.NewAPIError) {
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "audio/mpeg"
	}
	served := 0
	committed := false
	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if !committed {
				c.Writer.Header().Set("Content-Type", contentType)
				c.Writer.WriteHeader(resp.StatusCode)
				committed = true
			}
			if _, writeErr := c.Writer.Write(buf[:n]); writeErr != nil {
				logger.LogWarn(c, common.LogText("client stopped receiving the streamed speech after %d bytes", served))
				break
			}
			if flushErr := helper.FlushWriter(c); flushErr != nil {
				logger.LogWarn(c, common.LogText("failed to flush the streamed speech: %v", flushErr))
			}
			served += n
		}
		if readErr == nil {
			continue
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if !committed {
			// Nothing reached the caller yet: fail like the buffered path so
			// the billing session can settle and the error propagates. The
			// upstream opened the stream, so no automatic retry may double
			// the spend.
			if c.Request.Context().Err() != nil {
				c.Status(499)
				return usage, nil
			}
			logger.LogError(c, common.LogText("failed to read the streamed TTS body: %v", readErr))
			return nil, types.NewOpenAIError(errors.New("语音结果没有接收完整，系统已停止自动重试。请稍后查看记录，避免连续重复生成"), types.ErrorCodeReadResponseBodyFailed, http.StatusBadGateway, types.ErrOptionWithSkipRetry())
		}
		logger.LogWarn(c, common.LogText("streamed speech truncated after %d bytes: %v", served, readErr))
		break
	}
	if !committed {
		return nil, types.NewOpenAIError(errors.New("本次没有收到语音文件，系统已停止自动重试。请稍后查看记录，避免连续重复生成"), types.ErrorCodeEmptyResponse, http.StatusBadGateway, types.ErrOptionWithSkipRetry())
	}

	usage.PromptTokensDetails.TextTokens = usage.PromptTokens
	if strings.HasPrefix(contentType, "audio/mpeg") && served > 0 {
		// The same per-minute accounting as the buffered path, derived from
		// the pinned wire bitrate; QuotaRound keeps the conversion saturated.
		duration := float64(served) / officialMp3BytesPerSecond
		completionTokens := common.QuotaRound(math.Ceil(duration) / 60.0 * 1000)
		usage.CompletionTokens = completionTokens
		usage.CompletionTokenDetails.AudioTokens = completionTokens
	} else if served > 0 {
		sizeInKB := float64(served) / 1000.0
		estimatedTokens := common.QuotaRound(math.Ceil(sizeInKB))
		usage.CompletionTokens = estimatedTokens
		usage.CompletionTokenDetails.AudioTokens = estimatedTokens
	}
	usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	return usage, nil
}

func OpenaiSTTHandler(c *gin.Context, resp *http.Response, info *relaycommon.RelayInfo, responseFormat string) (*types.NewAPIError, *dto.Usage) {
	defer service.CloseResponseBodyGracefully(resp)

	responseBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return types.NewOpenAIError(err, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError), nil
	}
	// 写入新的 response body
	service.IOCopyBytesGracefully(c, resp, responseBody)

	var responseData struct {
		Usage *dto.Usage `json:"usage"`
	}
	if err := common.Unmarshal(responseBody, &responseData); err == nil && responseData.Usage != nil {
		if responseData.Usage.TotalTokens > 0 {
			usage := responseData.Usage
			if usage.PromptTokens == 0 {
				usage.PromptTokens = usage.InputTokens
			}
			if usage.CompletionTokens == 0 {
				usage.CompletionTokens = usage.OutputTokens
			}
			return nil, usage
		}
	}

	usage := &dto.Usage{}
	usage.PromptTokens = info.GetEstimatePromptTokens()
	usage.CompletionTokens = 0
	usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	return nil, usage
}
