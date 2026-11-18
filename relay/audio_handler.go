package relay

import (
	"errors"
	"fmt"
	"net/http"
	"regexp"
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
// private clone can be used without copying its UUID into the client. It
// returns the voice to send upstream and the voice to name in error text; the
// two differ only for a restored official clone, whose upstream id stays
// inside the relay.
func resolveOwnVoice(c *gin.Context, group string, voice string) (string, string, *types.NewAPIError) {
	// Without a database there is no per-user voice registry to resolve, so
	// the voice is passed through unchanged. A serving process always has one;
	// hosts and tests that relay straight to a vendor do not.
	if model.DB == nil {
		return voice, voice, nil
	}
	base, tuning, encoded := strings.Cut(voice, "~s~")
	visible, resolved, err := model.ResolveUserVoiceForGroup(c.GetInt("id"), base, c.GetInt("role") >= common.RoleAdminUser, group)
	if err != nil {
		if errors.Is(err, model.ErrUserVoiceForbidden) {
			return "", "", types.NewError(err, types.ErrorCodeAccessDenied, types.ErrOptionWithStatusCode(http.StatusForbidden), types.ErrOptionWithSkipRetry())
		}
		if errors.Is(err, model.ErrNoUsableUserClone) || errors.Is(err, model.ErrUserVoiceNotReady) ||
			errors.Is(err, model.ErrNoUsableOfficialClone) || errors.Is(err, model.ErrOfficialCloneStowed) ||
			errors.Is(err, model.ErrOfficialCloneWrongGroup) {
			return "", "", types.NewError(err, types.ErrorCodeInvalidRequest, types.ErrOptionWithStatusCode(http.StatusBadRequest), types.ErrOptionWithSkipRetry())
		}
		return "", "", types.NewError(errors.New("读取音色失败"), types.ErrorCodeQueryDataError, types.ErrOptionWithSkipRetry())
	}
	if encoded {
		return resolved + "~s~" + tuning, visible + "~s~" + tuning, nil
	}
	return resolved, visible, nil
}

// officialOpenAIVoiceAliases maps OpenAI's six built-in voice names to official
// premade voices. Clients such as Operit's OpenAI provider never read
// /v1/voices and send these names verbatim; the adapter's normal alias table
// points them at Chinese Vibi voices, which the official-only group rejects.
// The mapping is applied only to that group, so the smart and third-party
// groups keep their existing Chinese aliases.
var officialOpenAIVoiceAliases = map[string]string{
	"alloy":   "Sarah",
	"ash":     "Callum",
	"ballad":  "Adam",
	"coral":   "Alice",
	"echo":    "Adam",
	"fable":   "Bella",
	"onyx":    "George",
	"nova":    "Laura",
	"sage":    "Matilda",
	"shimmer": "Jessica",
	"verse":   "River",
}

func mapOfficialVoiceAlias(group, voice string) string {
	if group != "语音-官方" {
		return voice
	}
	base, tuning, encoded := strings.Cut(strings.TrimSpace(voice), "~s~")
	mapped, ok := officialOpenAIVoiceAliases[strings.ToLower(base)]
	if !ok {
		return voice
	}
	if encoded {
		return mapped + "~s~" + tuning
	}
	return mapped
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
		return types.NewError(errors.New("读取音色权限失败，请刷新页面后再试"), types.ErrorCodeQueryDataError, types.ErrOptionWithSkipRetry())
	}
	if !allowed {
		return types.NewError(
			errors.New("这个音色是别人克隆的，只有本人能用：请换成你自己克隆的音色，或者选一个公开音色"),
			types.ErrorCodeAccessDenied,
			types.ErrOptionWithSkipRetry(),
			types.ErrOptionWithStatusCode(http.StatusForbidden),
		)
	}
	return nil
}

// voiceIdPattern keeps only the characters a provider voice id can contain, so
// a rejected arbitrary client string cannot reshape the error text.
var voiceIdPattern = regexp.MustCompile(`[^A-Za-z0-9_-]`)

// voiceModelPattern is the same guard for model names, which do use dots
// (eleven-flash-v2.5). Dropping the dot made the advice URL name a model that
// does not exist.
var voiceModelPattern = regexp.MustCompile(`[^A-Za-z0-9._-]`)

// voiceNamePattern keeps a log voice's display name inside one sentence. A
// clone name is user-written, so it may contain quotes, newlines or markup
// that would otherwise break the error text around it.
var voiceNamePattern = regexp.MustCompile(`["\r\n` + "`" + `<>]`)

// annotateVoiceNotFound names the voice id the adapter rejected. The adapter's
// own wording says the id is not in the account catalog but not which one; a
// user with several ids, or a script retrying one, cannot tell what to change
// without it. The message also points at the two ways to get a usable id.
func annotateVoiceNotFound(apiErr *types.NewAPIError, voice, modelName string) {
	if apiErr == nil || !strings.Contains(strings.ToLower(apiErr.Error()), "voice was not found") {
		return
	}
	voiceId, _, _ := strings.Cut(strings.TrimSpace(voice), "~s~")
	voiceId = voiceIdPattern.ReplaceAllString(voiceId, "")
	if len([]rune(voiceId)) > 64 {
		voiceId = string([]rune(voiceId)[:64])
	}
	if voiceId == "" {
		voiceId = "（未提供）"
	}
	modelName = voiceModelPattern.ReplaceAllString(strings.TrimSpace(modelName), "")
	message := fmt.Sprintf(
		"你用的音色「%s」在这个账号用不了（The selected voice was not found）。打开「音色工坊」页面（/voice-studio），在音色下拉列表里重新选一个，再点一次生成；客户端（Operit 等）的音色列表是缓存的，换过令牌或分组后必须在客户端里点一次「刷新音色列表」，否则会一直重发这个旧音色。刚克隆的音色要等列表里显示「已完成」才可以用。接程序的用户可以用自己的密钥访问 GET /v1/voices?model=%s 查看可用音色。不要反复提交同一个音色。",
		voiceId, modelName,
	)
	apiErr.SetMessage(message)
	// ToOpenAIError returns RelayError verbatim for upstream errors, so the
	// client-visible body needs the same message, not only the log line.
	switch relayErr := apiErr.RelayError.(type) {
	case types.OpenAIError:
		relayErr.Message = message
		apiErr.RelayError = relayErr
	case types.ClaudeError:
		relayErr.Message = message
		apiErr.RelayError = relayErr
	}
}

// ownStandardCloneName answers "is this rejected id one of the caller's own
// standard-engine clones?" That case has a one-click fix — move it to the
// official account — and pointing at the clone's name instead of a UUID is
// what makes the advice followable. Errors are treated as "not one of them":
// the annotation is a hint, never a reason to fail a request that already
// failed.
func ownStandardCloneName(c *gin.Context, voiceId string) string {
	if model.DB == nil || c == nil {
		return ""
	}
	voiceId, _, _ = strings.Cut(strings.TrimSpace(voiceId), "~s~")
	if voiceId == "" {
		return ""
	}
	record, err := model.GetUserVoiceByVoiceId(voiceId)
	if err != nil || record == nil || record.UserId != c.GetInt("id") {
		return ""
	}
	if record.Engine == model.VoiceEngineOfficial {
		return ""
	}
	return strings.TrimSpace(record.VoiceName)
}

// annotateOfficialVoiceMismatch explains a group/voice mismatch. API clients
// cache the voice list per provider; after the user switches the token to the
// official group the client keeps sending the old Chinese voice id and sees
// only a generic 400. Name the rejected id and the refresh step so the user
// does not retry the same request.
//
// When the rejected id is the caller's own standard-engine clone the advice
// differs: switching group is optional, because 音色工坊 can move that clone to
// the official account and keep everything else as it is.
func annotateOfficialVoiceMismatch(apiErr *types.NewAPIError, voice, modelName, ownCloneName string) {
	if apiErr == nil {
		return
	}
	text := strings.ToLower(apiErr.Error())
	if !strings.Contains(text, "official route requires an official voice") &&
		!strings.Contains(text, "不是官方账号的音色") {
		return
	}
	voiceId, _, _ := strings.Cut(strings.TrimSpace(voice), "~s~")
	voiceId = voiceIdPattern.ReplaceAllString(voiceId, "")
	if len([]rune(voiceId)) > 64 {
		voiceId = string([]rune(voiceId)[:64])
	}
	if voiceId == "" {
		voiceId = "（未提供）"
	}
	modelName = voiceModelPattern.ReplaceAllString(strings.TrimSpace(modelName), "")
	// Naming the clone the user themselves created beats naming its UUID: the
	// 音色工坊 list shows names, so a UUID is unfindable there.
	shown := voiceId
	if name := voiceNamePattern.ReplaceAllString(strings.TrimSpace(ownCloneName), ""); name != "" {
		shown = name
	}
	var advice string
	if ownCloneName != "" {
		advice = "这是你自己克隆的音色，现在还只能在「语音-第三方」分组用。" +
			"想继续用「语音-官方」，打开「音色工坊」页面（/voice-studio），在这个音色上点「搬到官方」，大约 10 秒后就能在官方分组用了；" +
			"不搬也行，把令牌分组换成 语音-第三方（清仓免费）就能接着用现在的音色。"
	} else {
		advice = "直接换个官方音色重新提交即可：Sarah、Adam、Bella、Laura、Jessica、George，或者 alloy、echo、nova 这类名字；" +
			"要保留现在这个音色，把令牌分组换成 语音-第三方（清仓免费）即可，第三方通道也能合成这些音色。"
	}
	message := fmt.Sprintf(
		"你用的音色「%s」不能在「语音-官方」分组使用：这个分组只合成官方音色。"+
			"%s"+
			"换过分组或换过音色后，请在客户端刷新一次音色列表（GET /v1/voices?model=%s，现在只会列出当前分组能用的音色）；不要反复重试同一个音色。",
		shown, advice, modelName,
	)
	apiErr.SetMessage(message)
	switch relayErr := apiErr.RelayError.(type) {
	case types.OpenAIError:
		relayErr.Message = message
		apiErr.RelayError = relayErr
	case types.ClaudeError:
		relayErr.Message = message
		apiErr.RelayError = relayErr
	}
}

func AudioHelper(c *gin.Context, info *relaycommon.RelayInfo) (newAPIError *types.NewAPIError) {
	info.InitChannelMeta(c)

	audioReq, ok := info.Request.(*dto.AudioRequest)
	if !ok {
		return types.NewError(errors.New("invalid request type"), types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
	}
	audioReq.Voice = mapOfficialVoiceAlias(info.UsingGroup, audioReq.Voice)
	voice, displayVoice, newAPIError := resolveOwnVoice(c, info.UsingGroup, audioReq.Voice)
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
			annotateVoiceNotFound(newAPIError, displayVoice, audioReq.Model)
			annotateOfficialVoiceMismatch(newAPIError, displayVoice, audioReq.Model, ownStandardCloneName(c, displayVoice))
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
