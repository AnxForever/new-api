package relay

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// resolveOwnVoice expands the my-clone alias using the caller's identity, so a
// private clone can be used without copying its UUID into the client.
func resolveOwnVoice(c *gin.Context, voice string) (string, *types.NewAPIError) {
	if model.DB == nil {
		return "", types.NewError(errors.New("读取音色失败"), types.ErrorCodeQueryDataError, types.ErrOptionWithSkipRetry())
	}
	base, tuning, encoded := strings.Cut(voice, "~s~")
	resolved, err := model.ResolveUserVoiceForSpeech(c.GetInt("id"), base, c.GetInt("role") >= common.RoleAdminUser)
	if err != nil {
		if errors.Is(err, model.ErrUserVoiceForbidden) {
			return "", types.NewError(err, types.ErrorCodeAccessDenied, types.ErrOptionWithStatusCode(http.StatusForbidden), types.ErrOptionWithSkipRetry())
		}
		if errors.Is(err, model.ErrNoUsableUserClone) || errors.Is(err, model.ErrUserVoiceNotReady) {
			return "", types.NewError(err, types.ErrorCodeInvalidRequest, types.ErrOptionWithStatusCode(http.StatusBadRequest), types.ErrOptionWithSkipRetry())
		}
		return "", types.NewError(errors.New("读取音色失败"), types.ErrorCodeQueryDataError, types.ErrOptionWithSkipRetry())
	}
	if encoded {
		return resolved + "~s~" + tuning, nil
	}
	return resolved, nil
}

// ensureVoiceUsable blocks synthesis with someone else's private clone. The
// adapter reaches one shared upstream account, so the relay is the only layer
// that knows which site user is calling.
func ensureVoiceUsable(c *gin.Context, voiceId string) *types.NewAPIError {
	voiceId = strings.TrimSpace(voiceId)
	voiceId, _, _ = strings.Cut(voiceId, "~s~")
	if voiceId == "" || model.DB == nil {
		return nil
	}
	isAdmin := c.GetInt("role") >= common.RoleAdminUser
	allowed, err := model.VoiceVisibleTo(c.GetInt("id"), voiceId, isAdmin)
	if err != nil {
		return types.NewError(errors.New("读取音色权限失败"), types.ErrorCodeQueryDataError, types.ErrOptionWithSkipRetry())
	}
	if !allowed {
		return types.NewError(
			errors.New("该音色是私有的，只有创建者可以使用"),
			types.ErrorCodeAccessDenied,
			types.ErrOptionWithSkipRetry(),
			types.ErrOptionWithStatusCode(http.StatusForbidden),
		)
	}
	return nil
}

func AudioHelper(c *gin.Context, info *relaycommon.RelayInfo) (newAPIError *types.NewAPIError) {
	info.InitChannelMeta(c)

	audioReq, ok := info.Request.(*dto.AudioRequest)
	if !ok {
		return types.NewError(errors.New("invalid request type"), types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
	}
	voice, newAPIError := resolveOwnVoice(c, audioReq.Voice)
	if newAPIError != nil {
		return newAPIError
	}
	audioReq.Voice = voice
	if newAPIError := ensureVoiceUsable(c, audioReq.Voice); newAPIError != nil {
		return newAPIError
	}

	request, err := common.DeepCopy(audioReq)
	if err != nil {
		return types.NewError(fmt.Errorf("failed to copy request to AudioRequest: %w", err), types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
	}

	err = helper.ModelMappedHelper(c, info, request)
	if err != nil {
		return types.NewError(err, types.ErrorCodeChannelModelMappedError, types.ErrOptionWithSkipRetry())
	}

	adaptor := GetAdaptor(info.ApiType)
	if adaptor == nil {
		return types.NewError(fmt.Errorf("invalid api type: %d", info.ApiType), types.ErrorCodeInvalidApiType, types.ErrOptionWithSkipRetry())
	}
	adaptor.Init(info)

	ioReader, err := adaptor.ConvertAudioRequest(c, info, *request)
	if err != nil {
		return types.NewError(err, types.ErrorCodeConvertRequestFailed, types.ErrOptionWithSkipRetry())
	}

	resp, err := adaptor.DoRequest(c, info, ioReader)
	if err != nil {
		return types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
	}
	statusCodeMappingStr := c.GetString("status_code_mapping")

	var httpResp *http.Response
	if resp != nil {
		httpResp = resp.(*http.Response)
		if httpResp.StatusCode != http.StatusOK {
			newAPIError = service.RelayErrorHandler(c.Request.Context(), httpResp, false)
			// reset status code 重置状态码
			service.ResetStatusCode(newAPIError, statusCodeMappingStr)
			return newAPIError
		}
	}

	usage, newAPIError := adaptor.DoResponse(c, httpResp, info)
	if newAPIError != nil {
		// reset status code 重置状态码
		service.ResetStatusCode(newAPIError, statusCodeMappingStr)
		return newAPIError
	}
	if usage.(*dto.Usage).CompletionTokenDetails.AudioTokens > 0 || usage.(*dto.Usage).PromptTokensDetails.AudioTokens > 0 {
		service.PostAudioConsumeQuota(c, info, usage.(*dto.Usage), nil)
	} else {
		service.PostTextConsumeQuota(c, info, usage.(*dto.Usage), nil)
	}

	return nil
}
