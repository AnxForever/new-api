package relay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"strings"
	"unicode"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// resolveCloneName turns a clone's display name back into its id. Every voice
// list the site shows is keyed by the name the user typed when cloning, so a
// beginner copies that name into a client and gets back
// "A voice with voice_id 'Krueger' was not found" — a message that names a
// voice they cannot find because the id is a UUID. Accepting the name keeps
// that mistake from becoming an error at all. Names are only resolved for the
// caller's own clones, and only when the string is not already an id.
func resolveCloneName(c *gin.Context, group string, voice string) string {
	voice = strings.TrimSpace(voice)
	if model.DB == nil || voice == "" || c == nil {
		return voice
	}
	// Presets and ids are never re-resolved: a lookup by name would be one more
	// query on the hot path for every ordinary request.
	if record, err := model.GetUserVoiceBySpeechId(voice); err == nil && record != nil {
		return voice
	}
	// An official name must keep meaning the official voice even when someone
	// happened to name a clone the same thing.
	if presetVoiceName(voice) {
		return voice
	}
	record, err := model.GetUserVoiceByNameForGroup(c.GetInt("id"), voice, group)
	if err != nil || record == nil {
		return voice
	}
	return record.VoiceId
}

// presetVoiceName reports whether a string already means a voice without any
// clone: the OpenAI aliases, the official premade voices they map to, and the
// my-clone alias that resolveOwnVoice handles itself.
func presetVoiceName(voice string) bool {
	voice = strings.ToLower(strings.TrimSpace(voice))
	if voice == "" || voice == "my-clone" {
		return true
	}
	for alias, official := range officialOpenAIVoiceAliases {
		if voice == alias || voice == strings.ToLower(official) {
			return true
		}
	}
	return false
}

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
	base = resolveCloneName(c, group, base)
	visible, resolved, err := model.ResolveUserVoiceForGroup(c.GetInt("id"), base, callerIsAdmin(c), group)
	if err != nil {
		if errors.Is(err, model.ErrUserVoiceForbidden) {
			return "", "", types.NewError(err, types.ErrorCodeAccessDenied, types.ErrOptionWithStatusCode(http.StatusForbidden), types.ErrOptionWithSkipRetry())
		}
		if errors.Is(err, model.ErrNoUsableUserClone) || errors.Is(err, model.ErrUserVoiceNotReady) ||
			errors.Is(err, model.ErrNoUsableOfficialClone) || errors.Is(err, model.ErrOfficialCloneStowed) ||
			errors.Is(err, model.ErrOfficialCloneWrongGroup) || errors.Is(err, model.ErrUserVoiceRetired) {
			return "", "", types.NewError(err, types.ErrorCodeInvalidRequest, types.ErrOptionWithStatusCode(http.StatusBadRequest), types.ErrOptionWithSkipRetry())
		}
		return "", "", types.NewError(errors.New("读取音色失败"), types.ErrorCodeQueryDataError, types.ErrOptionWithSkipRetry())
	}
	if encoded {
		return resolved + "~s~" + tuning, visible + "~s~" + tuning, nil
	}
	return resolved, visible, nil
}

// PromoteCloneForOfficial rebuilds one of the caller's standard clones on the
// official account, or returns the official copy made earlier. The controller
// owns the official-clone budget and lock, so it installs this at startup; it
// stays nil in hosts and tests that never reach the official account.
var PromoteCloneForOfficial func(ctx context.Context, channelId int, source *model.UserVoice, isAdmin bool) (*model.UserVoice, error)

// promoteOwnCloneForOfficial handles the most common 语音-官方 mistake: the
// caller sends their own standard-engine clone, which the official account
// cannot speak. Instead of failing with "click 搬到官方", the clone is moved
// there now and the request continues with the official copy. Anything that is
// not the caller's own finished standard clone passes through untouched.
func promoteOwnCloneForOfficial(c *gin.Context, info *relaycommon.RelayInfo, voice, displayVoice string) (string, string, *types.NewAPIError) {
	if model.DB == nil || info == nil || info.ChannelMeta == nil || info.UsingGroup != model.OfficialCloneGroup || PromoteCloneForOfficial == nil {
		return voice, displayVoice, nil
	}
	// resolveOwnVoice already turned a typed name into an id, so only ids are
	// looked up here: a name fallback could promote a clone that merely shares
	// a preset's spelling.
	base, _, _ := strings.Cut(strings.TrimSpace(displayVoice), "~s~")
	record, err := model.GetUserVoiceBySpeechId(base)
	if err != nil || record == nil || record.Engine == model.VoiceEngineOfficial || record.UserId != c.GetInt("id") ||
		(record.Status != "" && record.Status != model.VoiceStatusDone) {
		return voice, displayVoice, nil
	}
	official, err := PromoteCloneForOfficial(c.Request.Context(), info.ChannelId, record, callerIsAdmin(c))
	if err != nil {
		name := strings.TrimSpace(record.VoiceName)
		if name == "" {
			name = record.VoiceId
		}
		return "", "", types.NewError(
			fmt.Errorf("你用的「%s」是你自己用标准引擎克隆的音色，「语音-官方」分组没法直接合成。我们刚才试过自动把它搬到官方，没成功：%s。可以这样处理：打开「音色工坊」（/voice-studio），先在一个不常用的官方克隆上点「收起」腾出名额，再在这个音色上点一次「搬到官方」；着急的话先换一个官方音色（Sarah、Adam、Bella 都可以）", name, strings.TrimRight(err.Error(), "。")),
			types.ErrorCodeInvalidRequest,
			types.ErrOptionWithStatusCode(http.StatusBadRequest),
			types.ErrOptionWithSkipRetry(),
		)
	}
	_, tuning, encoded := strings.Cut(voice, "~s~")
	target := official.VoiceId
	if encoded {
		target += "~s~" + tuning
	}
	return resolveOwnVoice(c, info.UsingGroup, target)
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

// callerIsAdmin reports whether the request comes from an administrator.
//
// Session routes put the role in the context, but API-key authentication only
// records the user id, so a context role of zero means "not a session" rather
// than "not an admin". Without the lookup every key holder — the site owner
// included — looked like a common user and was refused someone else's private
// clone even though the owner is meant to reach all of them. Speech requests
// are one synthesis each, so a single row read is cheap.
func callerIsAdmin(c *gin.Context) bool {
	if c.GetInt("role") >= common.RoleAdminUser {
		return true
	}
	userId := c.GetInt("id")
	if userId <= 0 {
		return false
	}
	user, err := model.GetUserById(userId, false)
	if err != nil || user == nil {
		return false
	}
	return user.Role >= common.RoleAdminUser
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
	allowed, err := model.VoiceVisibleTo(c.GetInt("id"), voiceId, callerIsAdmin(c))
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

// rejectUnknownVoiceId refuses an id that is within a couple of characters of
// a live site voice instead of sending it upstream, where the provider can only
// answer "not found". The caller almost always dropped characters while
// copying; naming the real id fixes it in one paste.
func rejectUnknownVoiceId(voice string) *types.NewAPIError {
	if model.DB == nil {
		return nil
	}
	base, _, _ := strings.Cut(strings.TrimSpace(voice), "~s~")
	if base == "" || presetVoiceName(base) {
		return nil
	}
	if record, err := model.GetUserVoiceBySpeechId(base); err != nil || record != nil {
		return nil
	}
	near, ok := model.FindVoiceIdNearMiss(base)
	if !ok {
		return nil
	}
	return types.NewError(
		fmt.Errorf("你填的音色 ID「%s」和本站音色「%s」只差一两个字符，多半是复制时少了或多了字符：从音色工坊的列表里复制完整的 ID 再试。", base, near),
		types.ErrorCodeInvalidRequest,
		types.ErrOptionWithStatusCode(http.StatusBadRequest),
		types.ErrOptionWithSkipRetry(),
	)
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
var voiceNamePattern = regexp.MustCompile("[\"\\r\\n`<>\\x00-\\x1f\\x7f]")

// voiceRejected reports whether the request failed because the voice id does
// not exist. The three layers word that differently and none of them is
// readable by a beginner:
//
//	adapter:      The selected voice was not found.
//	ElevenLabs:   A voice with voice_id 'x' was not found.
//	ElevenLabs:   An invalid ID has been received: 'x'.
//	facade:       unknown voice 'x'（音色不存在…）
//
// All of them mean the same thing to the caller, so all of them get the same
// message.
func voiceRejected(text string) bool {
	text = strings.ToLower(text)
	for _, marker := range []string{
		"voice was not found",
		"a voice with voice_id",
		"an invalid id has been received",
		"unknown voice",
		"官方音色库里也找不到",
		"找不到这个音色",
		"不在可用音色库",
	} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return false
}

// voiceMissingOnAccount reports the facade's two "this id is not on the account
// that serves this group" refusals. They are not a catalog miss: the voice may
// exist on the site, just not on the upstream account this group routes to.
//
//	status 404: {"error":"voice not found or not owned by you"}
//	status 404: {"error":"official voice not found: zh_female_…"}
func voiceMissingOnAccount(text string) bool {
	text = strings.ToLower(text)
	return strings.Contains(text, "voice not found or not owned by you") ||
		strings.Contains(text, "official voice not found")
}

// accountVoiceIdPattern pulls the id the facade named out of its own sentence,
// so the message can quote the voice that actually failed rather than the one
// the caller typed — they differ when a client sends a preset alias.
var accountVoiceIdPattern = regexp.MustCompile(`(?:official voice not found|not owned by you)[^A-Za-z0-9_-]*([A-Za-z0-9_-]{4,})`)

// annotateVoiceMissingOnAccount explains a voice that the group's upstream
// account does not hold. Without this the caller saw the facade sentence
// verbatim in English, which says nothing about what to click.
func annotateVoiceMissingOnAccount(apiErr *types.NewAPIError, voice, ownCloneName string) {
	if apiErr == nil || !voiceMissingOnAccount(apiErr.Error()) {
		return
	}
	shown := strings.TrimSpace(ownCloneName)
	if shown == "" {
		if match := accountVoiceIdPattern.FindStringSubmatch(apiErr.Error()); len(match) == 2 {
			shown = match[1]
		}
	}
	if shown == "" {
		shown, _, _ = strings.Cut(strings.TrimSpace(voice), "~s~")
	}
	shown = voiceIdPattern.ReplaceAllString(strings.TrimSpace(shown), "")
	if len([]rune(shown)) > 64 {
		shown = string([]rune(shown)[:64])
	}
	if shown == "" {
		shown = "（未提供）"
	}
	message := fmt.Sprintf(
		"音色「%s」不能在当前分组使用。请切换到它所属的分组，或在音色工坊（/voice-studio）重新选择标有「官方」的音色；自己的标准克隆可点击「搬到官方」。",
		shown,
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

// annotateVoiceNotFound names the voice id the adapter rejected. The adapter's
// own wording says the id is not in the account catalog but not which one; a
// user with several ids, or a script retrying one, cannot tell what to change
// without it. The message also points at the two ways to get a usable id.
func annotateVoiceNotFound(c *gin.Context, apiErr *types.NewAPIError, voice, modelName, ownCloneName string, availableNames []string) {
	if apiErr == nil || !voiceRejected(apiErr.Error()) {
		return
	}
	voiceId, _, _ := strings.Cut(strings.TrimSpace(voice), "~s~")
	voiceId = voiceNamePattern.ReplaceAllString(voiceId, "")
	if len([]rune(voiceId)) > 128 {
		voiceId = string([]rune(voiceId)[:128])
	}
	if voiceId == "" {
		voiceId = i18n.T(c, i18n.MsgSpeechVoiceUnspecified)
	}
	modelName = voiceModelPattern.ReplaceAllString(strings.TrimSpace(modelName), "")
	shown := voiceId
	if name := voiceNamePattern.ReplaceAllString(strings.TrimSpace(ownCloneName), ""); name != "" {
		shown = name
	}
	message := i18n.T(c, i18n.MsgSpeechVoiceNotFound, map[string]any{"Voice": shown, "Model": modelName})
	cleanNames := make([]string, 0, len(availableNames))
	for _, name := range availableNames {
		name = voiceNamePattern.ReplaceAllString(strings.TrimSpace(name), "")
		if name != "" {
			cleanNames = append(cleanNames, name)
		}
	}
	if len(cleanNames) > 0 {
		message += " " + i18n.T(c, i18n.MsgSpeechVoiceNames, map[string]any{"Names": strings.Join(cleanNames, ", ")})
	} else {
		message += " " + i18n.T(c, i18n.MsgSpeechVoiceNoPrivate)
	}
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

// ownCloneName answers "is the rejected voice one of the caller's own clones?"
// so the message can name it instead of its UUID. The caller may have sent
// either the id or the display name the moment they copied it, so both are
// tried. Errors are treated as "not one of them": the annotation is a hint,
// never a reason to fail a request that already failed.
func ownCloneRecord(c *gin.Context, voice string) *model.UserVoice {
	if model.DB == nil || c == nil {
		return nil
	}
	base, _, _ := strings.Cut(strings.TrimSpace(voice), "~s~")
	if base == "" {
		return nil
	}
	record, err := model.GetUserVoiceBySpeechId(base)
	if err == nil && record != nil {
		if record.UserId == c.GetInt("id") {
			return record
		}
		return nil
	}
	record, err = model.GetUserVoiceByName(c.GetInt("id"), base)
	if err != nil {
		return nil
	}
	return record
}

// ownStandardCloneName returns the name of the caller's own non-official clone
// for the rejected voice, or "". That case has a one-click fix — move it to
// the official account — and pointing at the clone's name instead of a UUID is
// what makes the advice followable.
func ownStandardCloneName(c *gin.Context, voiceId string) string {
	record := ownCloneRecord(c, voiceId)
	if record == nil || record.Engine == model.VoiceEngineOfficial {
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
	voiceId = voiceNamePattern.ReplaceAllString(voiceId, "")
	if len([]rune(voiceId)) > 128 {
		voiceId = string([]rune(voiceId)[:128])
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
		// 标准引擎克隆在官方分组不能合成，唯一不换声音的路是搬到官方；
		// 搬到官方要占官方名额，名额满了先在工坊里收起一个不用的。
		advice = "这是你自己用标准引擎克隆的音色，「语音-官方」分组只合成官方音色，所以要先把它搬过来：" +
			"打开「音色工坊」页面（/voice-studio），在这个音色上点「搬到官方」，大约 10 秒后就能在官方分组用了。" +
			"如果提示名额已满，先在列表里给一个不常用的官方克隆点「收起」腾出名额，再点「搬到官方」。"
	} else if strings.Contains(text, "本站音色列表里也没有") {
		// An id the site never had — usually copied from the ElevenLabs
		// website. Switching groups would fail the same way, so only offer
		// voices that work.
		advice = "这个编号本站没有收录（常见原因：从 ElevenLabs 官网或别的网站复制来的，本站用不了），换分组也没用。" +
			"最简单的办法：音色那一栏改填 Sarah、Adam、Bella、Laura、Jessica、George 里任意一个；" +
			"想挑别的，打开「音色工坊」页面（/voice-studio），在音色下拉里选一个标着「官方」的。"
	} else {
		// The caller does not own this voice, so「搬到官方」is not theirs to do:
		// only offer picking another official voice.
		advice = "直接换个官方音色重新提交即可：Sarah、Adam、Bella、Laura、Jessica、George，或者 alloy、echo、nova 这类名字；" +
			"想挑别的，打开「音色工坊」页面（/voice-studio），在音色下拉里选一个标着「官方」的。"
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

// transportFailureWording matches the sentences the three layers produce when
// the upstream request dies instead of answering: a dropped connection through
// Go's http client, the facade's own timeout, or Cloudflare's error page.
func transportFailure(text string) bool {
	text = strings.ToLower(text)
	for _, marker := range []string{
		"do request failed",
		"elevenlabs request failed",
		"the read operation timed out",
		"bad gateway",
		"cloudflare",
		"context deadline exceeded",
		"connection reset",
	} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return false
}

// annotateTransportFailure turns "upstream error: do request failed" into
// something a beginner can act on. The request never reached a working
// upstream, so nothing the caller wrote is wrong; the only useful advice is
// how long to wait and what to change if waiting does not help. The status
// code is left alone: clients retry 5xx on their own schedule.
func annotateTransportFailure(apiErr *types.NewAPIError) {
	if apiErr == nil || apiErr.StatusCode < http.StatusInternalServerError {
		return
	}
	if !transportFailure(apiErr.Error()) {
		return
	}
	message := "这次没有合成出来：上游语音服务器没响应，不是你填错了。" +
		"等 10 秒左右再点一次；如果换一个官方音色（Sarah、Adam、Bella）能出来，说明是这个音色那边的问题" +
		"（换音色可以在「音色工坊」页面 /voice-studio 里挑，也可以直接把音色那一栏填成 Sarah）；一直不行就联系站长，带上失败时间。"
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

func hasHan(text string) bool {
	return strings.ContainsFunc(text, func(r rune) bool { return unicode.Is(unicode.Han, r) })
}

// unexplainedVoiceMessage picks the plain-Chinese sentence for an upstream
// error nothing above recognised. Callers are RP players reading a toast or a
// client popup; an English status line tells them neither whether they did
// something wrong nor what to press next.
func unexplainedVoiceMessage(text string, status int) string {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "stability must be one of"):
		return "这个模型的「稳定性」只能选 0、0.5、1 三档，你填的值它不接受。" +
			"在客户端或「音色工坊」里把稳定性改成 0.5（或者删掉这一项用默认值），再生成一次。"
	case strings.Contains(lower, "invalid model_id"), strings.Contains(lower, "model not found"):
		return "模型名填错了，语音服务不认识这个模型。" +
			"打开「音色工坊」页面（/voice-studio）看模型下拉里有哪些，照着填（例如 eleven-v3、eleven-flash-v2.5）；客户端里请点一次「刷新模型列表」。"
	case status == http.StatusTooManyRequests:
		return "语音服务这会儿太忙了（高峰限流，不是你操作的问题）。等 30 秒左右再点一次生成；" +
			"连着几次都这样就先少合成一点，稍后再来。"
	case status == http.StatusRequestEntityTooLarge:
		return "这次的内容太长了，语音服务一次收不下。把文本分成几段（每段几百字以内）分别生成。"
	case status == http.StatusUnauthorized, status == http.StatusPaymentRequired, status == http.StatusForbidden:
		return "本站的语音账号这会儿出了问题（不是你的令牌或余额的问题），站长会尽快处理。" +
			"着急的话先换一个官方音色（Sarah、Adam、Bella）试试；还不行就过一会儿再来。"
	case status >= http.StatusInternalServerError:
		return "这次没有合成出来：上游语音服务器出错了，不是你填错了。" +
			"等 10 秒左右再点一次；如果换一个官方音色（Sarah、Adam、Bella）能出来，说明是这个音色那边的问题；一直不行就联系站长，带上失败时间。"
	default:
		return "语音服务没有接受这次请求。请检查三件事：文本不要为空；音色从「音色工坊」页面（/voice-studio）的列表里选；" +
			"语速、稳定性这类参数先改回默认值。改完再生成一次，客户端里记得刷新一次音色列表。"
	}
}

// annotateUnexplained is the last annotation in the chain: anything still in
// English after the specific rewrites above gets a Chinese sentence chosen by
// keyword and status. The original wording goes to the server log so the
// operator can still see what upstream said.
func annotateUnexplained(c *gin.Context, apiErr *types.NewAPIError) {
	if apiErr == nil {
		return
	}
	// A caller that hung up is not an upstream failure to explain; every hint
	// below is about text or settings, and none of them can be acted on.
	if apiErr.GetErrorCode() == types.ErrorCodeClientCanceled {
		return
	}
	original := apiErr.Error()
	if hasHan(original) {
		return
	}
	if c != nil {
		logger.LogWarn(c, "voice upstream error rewritten for the user: status=%d message=%s", apiErr.StatusCode, original)
	}
	message := unexplainedVoiceMessage(original, apiErr.StatusCode)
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

// resolveVoiceCharacter swaps a character name the client sent for the voice
// bound to it. Chat clients carry one voice per request, so a group chat would
// otherwise speak every character in the same voice; the name is the only
// per-character value such a client can send. A string that already means a
// voice keeps meaning that voice, so a binding can never shadow a preset or a
// clone id.
func resolveVoiceCharacter(c *gin.Context, group, voice string) (*model.VoiceCharacter, string) {
	if model.DB == nil || c == nil {
		return nil, voice
	}
	userId := c.GetInt("id")
	if userId <= 0 {
		return nil, voice
	}
	base, tuning, encoded := strings.Cut(strings.TrimSpace(voice), "~s~")
	if base == "" || presetVoiceName(base) {
		return nil, voice
	}
	if record, err := model.GetUserVoiceBySpeechId(base); err == nil && record != nil {
		return nil, voice
	}
	character, err := model.GetVoiceCharacterByName(userId, group, base)
	if err != nil || character == nil || strings.TrimSpace(character.VoiceId) == "" {
		return nil, voice
	}
	bound := strings.TrimSpace(character.VoiceId)
	if encoded {
		bound += "~s~" + tuning
	}
	return character, bound
}

// applyVoiceProfileDefaults fills tuning the client did not send from the
// caller's default voice profile. Chat clients (SillyTavern, Chatbox) only
// know model + voice, so a profile saved in the studio is the only way the
// per-character stability, effects and dictionary survive a client switch or
// another device. Explicit request fields always win; a `~s~` tuning blob
// already carries the caller's settings and is left alone. A character binding
// supplies its own tuning instead of the default profile, which is what lets
// two characters share one upstream voice with different settings.
func applyVoiceProfileDefaults(c *gin.Context, info *relaycommon.RelayInfo, request *dto.AudioRequest, displayVoice, requestedVoice string, character *model.VoiceCharacter) {
	if model.DB == nil || info == nil || request == nil {
		return
	}
	userId := c.GetInt("id")
	if userId <= 0 {
		return
	}
	if strings.Contains(requestedVoice, "~s~") || strings.Contains(displayVoice, "~s~") {
		return
	}
	if len(request.VoiceSettings) > 0 && len(request.AudioEffects) > 0 && len(request.PronunciationDictionaryIDs) > 0 {
		return
	}
	// A pinned tuning is the voice's identity: an administrator signed off that
	// take, so it outranks a profile saved by whoever happens to be calling.
	if len(request.VoiceSettings) == 0 {
		voiceId, _, _ := strings.Cut(strings.TrimSpace(displayVoice), "~s~")
		if voiceId == "" {
			voiceId, _, _ = strings.Cut(strings.TrimSpace(requestedVoice), "~s~")
		}
		if tuning := model.GetVoiceTuningDefault(voiceId); tuning != nil {
			if encoded, err := common.Marshal(tuning); err == nil {
				request.VoiceSettings = encoded
			}
		}
	}
	settings, effects, dicts := "", "", ""
	if character != nil {
		settings, effects, dicts = character.Settings, character.Effects, character.DictionaryIds
	} else {
		profile := defaultVoiceProfileFor(userId, info.UsingGroup, displayVoice, requestedVoice)
		if profile == nil {
			return
		}
		settings, effects, dicts = profile.Settings, profile.Effects, profile.DictionaryIds
	}
	if len(request.VoiceSettings) == 0 && settings != "" && settings != "{}" {
		var stored map[string]any
		if common.UnmarshalJsonStr(settings, &stored) == nil {
			// A top-level `speed` is the OpenAI field and must win over a
			// profile that also stores a speed.
			if request.Speed != nil {
				delete(stored, "speed")
			}
			if len(stored) > 0 {
				if encoded, err := common.Marshal(stored); err == nil {
					request.VoiceSettings = encoded
				}
			}
		}
	}
	if len(request.AudioEffects) == 0 && effects != "" && effects != "{}" {
		request.AudioEffects = json.RawMessage(effects)
	}
	// Pronunciation dictionaries exist on the official account only; a profile
	// saved in another group must not smuggle one into a route that rejects it.
	if len(request.PronunciationDictionaryIDs) == 0 && info.UsingGroup == model.OfficialCloneGroup &&
		dicts != "" && dicts != "[]" {
		var ids []string
		if common.UnmarshalJsonStr(dicts, &ids) == nil && len(ids) > 0 {
			// A dictionary deleted after the profile was saved must not break
			// synthesis; drop it and keep the rest of the profile.
			if model.VerifyUserPronunciationDicts(userId, ids) == nil {
				request.PronunciationDictionaryIDs = ids
			}
		}
	}
}

// defaultVoiceProfileFor tries the id the site shows first, then the string
// the client actually sent: a client may keep a preset name or a clone name
// while the relay resolves it to an id.
func defaultVoiceProfileFor(userId int, group, displayVoice, requestedVoice string) *model.VoiceProfile {
	seen := map[string]bool{}
	for _, raw := range []string{displayVoice, requestedVoice} {
		voice := strings.TrimSpace(raw)
		if voice == "" || seen[voice] {
			continue
		}
		seen[voice] = true
		profile, err := model.GetDefaultVoiceProfile(userId, group, voice)
		if err != nil {
			return nil
		}
		if profile != nil {
			return profile
		}
	}
	return nil
}

func applyAudioParamOverride(c *gin.Context, info *relaycommon.RelayInfo, request *dto.AudioRequest) error {
	if info == nil || info.ChannelMeta == nil || len(info.ParamOverride) == 0 {
		return nil
	}
	body, err := common.Marshal(request)
	if err != nil {
		return err
	}
	body, err = relaycommon.ApplyParamOverrideWithRelayInfo(body, info)
	if err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := common.Unmarshal(body, &fields); err != nil {
		return err
	}
	requestType := reflect.TypeOf(dto.AudioRequest{})
	allowed := make(map[string]struct{}, requestType.NumField())
	for i := range requestType.NumField() {
		name := strings.Split(requestType.Field(i).Tag.Get("json"), ",")[0]
		if name != "" && name != "-" {
			allowed[name] = struct{}{}
		}
	}
	for name := range fields {
		if _, ok := allowed[name]; !ok {
			return fmt.Errorf("unsupported audio override field %q", name)
		}
	}
	var updated dto.AudioRequest
	if err := common.Unmarshal(body, &updated); err != nil {
		return err
	}
	*request = updated
	info.Request = request
	info.IsStream = request.IsStream(c.Request)
	return nil
}

func AudioHelper(c *gin.Context, info *relaycommon.RelayInfo) (newAPIError *types.NewAPIError) {
	info.InitChannelMeta(c)

	audioReq, ok := info.Request.(*dto.AudioRequest)
	if !ok {
		return types.NewError(errors.New("invalid request type"), types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
	}
	if strings.TrimSpace(audioReq.Voice) == "" {
		modelName := voiceModelPattern.ReplaceAllString(strings.TrimSpace(audioReq.Model), "")
		message := i18n.T(c, i18n.MsgSpeechVoiceRequired, map[string]any{"Model": modelName})
		return types.NewError(
			errors.New(message),
			types.ErrorCodeInvalidRequest,
			types.ErrOptionWithStatusCode(http.StatusBadRequest),
			types.ErrOptionWithSkipRetry(),
		)
	}
	// Pronunciation dictionaries exist on the official account only, and only
	// their owner may apply them. Refuse here so neither the third-party route
	// nor another user's dictionary is silently ignored mid-stream.
	if len(audioReq.PronunciationDictionaryIDs) > 0 {
		if info.UsingGroup != model.OfficialCloneGroup {
			return types.NewError(
				errors.New("发音词典只能在 语音-官方 分组使用：把令牌分组换成 语音-官方 再试"),
				types.ErrorCodeInvalidRequest,
				types.ErrOptionWithStatusCode(http.StatusBadRequest),
				types.ErrOptionWithSkipRetry(),
			)
		}
		if err := model.VerifyUserPronunciationDicts(c.GetInt("id"), audioReq.PronunciationDictionaryIDs); err != nil {
			return types.NewError(
				err,
				types.ErrorCodeInvalidRequest,
				types.ErrOptionWithStatusCode(http.StatusBadRequest),
				types.ErrOptionWithSkipRetry(),
			)
		}
	}
	audioReq.Voice = mapOfficialVoiceAlias(info.UsingGroup, audioReq.Voice)
	requestedVoice := audioReq.Voice
	character, characterVoice := resolveVoiceCharacter(c, info.UsingGroup, audioReq.Voice)
	if character != nil {
		audioReq.Voice = characterVoice
	}
	voice, displayVoice, newAPIError := resolveOwnVoice(c, info.UsingGroup, audioReq.Voice)
	if newAPIError != nil {
		return newAPIError
	}
	voice, displayVoice, newAPIError = promoteOwnCloneForOfficial(c, info, voice, displayVoice)
	if newAPIError != nil {
		return newAPIError
	}
	audioReq.Voice = voice
	if newAPIError := rejectUnknownVoiceId(audioReq.Voice); newAPIError != nil {
		return newAPIError
	}
	if newAPIError := ensureVoiceUsable(c, audioReq.Voice); newAPIError != nil {
		return newAPIError
	}
	// Shared-library voices earn their slot by being used; anything outside the
	// pool is a no-op and the check itself is cached in memory.
	if info.UsingGroup == model.OfficialCloneGroup {
		model.TouchVoiceLibraryUsage(audioReq.Voice, common.GetTimestamp())
	}

	request, err := common.DeepCopy(audioReq)
	if err != nil {
		return types.NewError(fmt.Errorf("failed to copy request to AudioRequest: %w", err), types.ErrorCodeInvalidRequest, types.ErrOptionWithSkipRetry())
	}
	applyVoiceProfileDefaults(c, info, request, displayVoice, requestedVoice, character)

	err = helper.ModelMappedHelper(c, info, request)
	if err != nil {
		return types.NewError(err, types.ErrorCodeChannelModelMappedError, types.ErrOptionWithSkipRetry())
	}
	if err := applyAudioParamOverride(c, info, request); err != nil {
		return newAPIErrorFromParamOverride(err)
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
		newAPIError = types.NewOpenAIError(err, types.ErrorCodeDoRequestFailed, http.StatusInternalServerError)
		annotateTransportFailure(newAPIError)
		annotateUnexplained(c, newAPIError)
		return newAPIError
	}
	statusCodeMappingStr := c.GetString("status_code_mapping")

	var httpResp *http.Response
	if resp != nil {
		httpResp = resp.(*http.Response)
		if httpResp.StatusCode != http.StatusOK {
			newAPIError = service.RelayErrorHandler(c.Request.Context(), httpResp, false)
			// The adapter may already have submitted a paid generation. Retrying
			// this error, even on another channel, would submit another one.
			if newAPIError.GetErrorCode() == "speech_result_unknown" {
				types.ErrOptionWithSkipRetry()(newAPIError)
				annotateUnexplained(c, newAPIError)
				return newAPIError
			}
			// reset status code 重置状态码
			service.ResetStatusCode(newAPIError, statusCodeMappingStr)
			ownClone := ownStandardCloneName(c, displayVoice)
			availableNames, _ := model.ListUsableVoiceNames(c.GetInt("id"), info.UsingGroup, 3)
			annotateVoiceNotFound(c, newAPIError, displayVoice, audioReq.Model, ownClone, availableNames)
			annotateVoiceMissingOnAccount(newAPIError, displayVoice, ownClone)
			annotateOfficialVoiceMismatch(newAPIError, displayVoice, audioReq.Model, ownClone)
			annotateTransportFailure(newAPIError)
			annotateUnexplained(c, newAPIError)
			return newAPIError
		}
	}

	usage, newAPIError := adaptor.DoResponse(c, httpResp, info)
	if newAPIError != nil {
		// A local delivery failure must stay a failure, even when a channel
		// maps upstream errors to 200. It must never trigger another generation.
		if !types.IsSkipRetryError(newAPIError) {
			service.ResetStatusCode(newAPIError, statusCodeMappingStr)
		}
		annotateUnexplained(c, newAPIError)
		return newAPIError
	}
	if usage.(*dto.Usage).CompletionTokenDetails.AudioTokens > 0 || usage.(*dto.Usage).PromptTokensDetails.AudioTokens > 0 {
		service.PostAudioConsumeQuota(c, info, usage.(*dto.Usage), nil)
	} else {
		service.PostTextConsumeQuota(c, info, usage.(*dto.Usage), nil)
	}

	return nil
}
