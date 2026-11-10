package controller

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relay"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	relaykittypes "github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/service/assistant"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/gin-gonic/gin"
)

// assistantModelClient runs one chat completion against a site channel without
// touching the billing pipeline. It reuses the same adaptor path as the
// channel tester, so model mapping, parameter overrides and protocol
// conversion behave like production.
type assistantModelClient struct {
	ginContext *gin.Context
	userID     int
	cfg        assistant_setting.AssistantSetting
}

func (client *assistantModelClient) Complete(ctx context.Context, request *dto.GeneralOpenAIRequest, onDelta func(assistant.ModelDelta) error) (assistant.ModelResult, error) {
	// v1 is intentionally non-streaming upstream: the response is parsed once,
	// then delivered to the browser through our own event protocol. This keeps
	// protocol conversion in the adaptor and avoids intercepting SSE writers.
	stream := false
	request.Stream = &stream
	request.StreamOptions = nil

	type outcome struct {
		result assistant.ModelResult
		err    error
	}
	done := make(chan outcome, 1)

	go func() {
		result, err := client.run(ctx, request)
		done <- outcome{result: result, err: err}
	}()

	select {
	case <-ctx.Done():
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeTimeout, "Request timed out")
	case out := <-done:
		if out.err != nil {
			return out.result, out.err
		}
		if out.result.Content != "" {
			if err := onDelta(assistant.ModelDelta{Text: out.result.Content}); err != nil {
				return out.result, err
			}
		}
		return out.result, nil
	}
}

func (client *assistantModelClient) run(ctx context.Context, request *dto.GeneralOpenAIRequest) (assistant.ModelResult, error) {
	recorder := httptest.NewRecorder()
	relayContext, _ := gin.CreateTestContext(recorder)

	// Start with an internal request instead of cloning the dashboard request.
	// No browser header, query string or credential is available to adaptors,
	// parameter overrides or channel header passthrough rules.
	relayContext.Request, _ = http.NewRequestWithContext(logger.WithSensitiveRequest(ctx), http.MethodPost,
		"/v1/chat/completions", http.NoBody)
	relayContext.Request.Header.Set("Content-Type", "application/json")

	relayContext.Set("id", client.userID)
	relayContext.Set("group", client.cfg.Group)
	relayContext.Set("user_group", client.cfg.Group)
	common.SetContextKey(relayContext, constant.ContextKeyUsingGroup, client.cfg.Group)
	common.SetContextKey(relayContext, constant.ContextKeyTokenGroup, client.cfg.Group)
	relayContext.Set("relay_mode", relayconstant.RelayModeChatCompletions)

	channel, err := client.selectChannel(relayContext)
	if err != nil {
		return assistant.ModelResult{}, err
	}
	relayContext.Set("channel", channel.Type)
	relayContext.Set("base_url", channel.GetBaseURL())
	if apiErr := middleware.SetupContextForSelectedChannel(relayContext, channel, client.cfg.Model); apiErr != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}

	info, genErr := relaycommon.GenRelayInfo(relayContext, relaykittypes.RelayFormatOpenAI, request, nil)
	if genErr != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	info.InitChannelMeta(relayContext)
	info.IsChannelTest = true

	if err := helper.ModelMappedHelper(relayContext, info, request); err != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	if err := helper.ApplyReasoningModelSuffix(relayContext, info, request); err != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	upstreamModel := info.UpstreamModelName
	if upstreamModel == "" {
		upstreamModel = info.OriginModelName
	}
	request.SetModelName(upstreamModel)

	apiType, _ := common.ChannelType2APIType(channel.Type)
	adaptor := relay.GetAdaptor(apiType)
	if adaptor == nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	adaptor.Init(info)

	converted, convErr := adaptor.ConvertOpenAIRequest(relayContext, info, request)
	if convErr != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	body, marshalErr := common.Marshal(converted)
	if marshalErr != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	body, fieldErr := relaycommon.RemoveDisabledFields(body, info.ChannelOtherSettings, info.ChannelSetting.PassThroughBodyEnabled)
	if fieldErr != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	if len(info.ParamOverride) > 0 {
		body, fieldErr = relaycommon.ApplyParamOverrideWithRelayInfo(body, info)
		if fieldErr != nil {
			return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
		}
	}

	relayContext.Request.Body = io.NopCloser(bytes.NewReader(body))
	responseAny, doErr := adaptor.DoRequest(relayContext, info, bytes.NewReader(body))
	if doErr != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	httpResponse, ok := responseAny.(*http.Response)
	if !ok || httpResponse == nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	defer httpResponse.Body.Close()
	if httpResponse.StatusCode != http.StatusOK {
		// Do not parse/log an upstream error body: providers can echo prompts
		// or credentials in it. The browser receives only a fixed safe error.
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	if _, respErr := adaptor.DoResponse(relayContext, httpResponse, info); respErr != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	return parseAssistantRelayResponse(recorder.Body.Bytes())
}

func (client *assistantModelClient) selectChannel(c *gin.Context) (*model.Channel, error) {
	if client.cfg.ChannelID > 0 {
		channel, err := model.CacheGetChannel(client.cfg.ChannelID)
		if err != nil || channel == nil || channel.Status != common.ChannelStatusEnabled {
			return nil, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
		}
		return channel, nil
	}
	channel, _, err := service.CacheGetRandomSatisfiedChannel(&service.RetryParam{
		Ctx:         c,
		TokenGroup:  client.cfg.Group,
		ModelName:   client.cfg.Model,
		RequestPath: "/v1/chat/completions",
	})
	if err != nil || channel == nil {
		return nil, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	return channel, nil
}

func parseAssistantRelayResponse(body []byte) (assistant.ModelResult, error) {
	var response dto.OpenAITextResponse
	if err := common.Unmarshal(body, &response); err != nil {
		return assistant.ModelResult{}, assistant.NewError(assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
	}
	result := assistant.ModelResult{}
	if len(response.Choices) == 0 {
		return result, nil
	}
	choice := response.Choices[0]
	result.Content = choice.Message.StringContent()
	result.FinishReason = choice.FinishReason
	for _, call := range choice.Message.ParseToolCalls() {
		result.ToolCalls = append(result.ToolCalls, dto.ToolCallResponse{
			ID:       call.ID,
			Type:     "function",
			Function: dto.FunctionResponse{Name: call.Function.Name, Arguments: call.Function.Arguments},
		})
	}
	return result, nil
}

// writeAssistantEvent is the SSE writer shared by the chat handler.
func writeAssistantEvent(c *gin.Context, event string, data any) error {
	if err := c.Request.Context().Err(); err != nil {
		return err
	}
	payload, err := common.Marshal(data)
	if err != nil {
		return err
	}
	var builder strings.Builder
	builder.WriteString("event: ")
	builder.WriteString(event)
	builder.WriteString("\ndata: ")
	builder.Write(payload)
	builder.WriteString("\n\n")
	_, err = fmt.Fprint(c.Writer, builder.String())
	if err != nil {
		return err
	}
	c.Writer.Flush()
	return nil
}
