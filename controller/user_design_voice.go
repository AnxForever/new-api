package controller

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
)

// One-sentence voice design: the caller describes the voice they want, the
// shared official account generates a few takes, and the one they keep becomes
// an ordinary official voice they own — no recording, no waiting for a clone
// to finish. Because the account caps slots and monthly edits, a saved design
// voice goes through the same reservation as a sample clone; because it has no
// recording, it is never auto-stowed and cannot be restored.

const (
	// A preview round spends a conservative block of official credits, so it
	// is rationed per user per day instead of priced per use.
	designPreviewDailyLimit = 3
	designDescriptionMin    = 8
	// ElevenLabs rejects a description under 20 characters. A Chinese
	// sentence of eight already says what someone wants, so a neutral tail
	// finishes it instead of making them type filler.
	designDescriptionPad = "，声音自然、清晰，适合日常朗读"
	// eleven_ttv_v3 is the current documented model and the only one that
	// takes a reference recording; v2 stays available because it is the only
	// one that accepts `quality`.
	designDefaultModel = "eleven_ttv_v3"
	// Premade comparisons for the model-gated parameters. Sending one to the
	// wrong model is a 400 upstream, so the check happens before the design
	// reservation is spent.
	designModelV2   = "eleven_multilingual_ttv_v2"
	designModelV3   = "eleven_ttv_v3"
	designModelFish = "voice-design-1"
	// Reference audio travels base64 inside the JSON body, so 8 MiB of audio
	// arrives as ~11 MiB of text.
	designReferenceMaxBytes = 8 << 20
)

var (
	designGeneratedIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$`)
	// The preview carries the language it was generated in; keep only a plain
	// language tag so the picker can show it instead of "未知语言".
	designLanguagePattern = regexp.MustCompile(`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$`)
)

// designPreviewBody is everything the dialog may ask for. Every field but the
// description is optional; the zero values mean "let the provider decide".
type designPreviewBody struct {
	Description           string   `json:"description"`
	Model                 string   `json:"model_id"`
	ReferenceText         string   `json:"reference_text"`
	Language              string   `json:"language"`
	N                     *int     `json:"n"`
	Speed                 *float64 `json:"speed"`
	NumStep               *int     `json:"num_step"`
	InstructGuidanceScale *float64 `json:"instruct_guidance_scale"`
	GuidanceScale         *float64 `json:"guidance_scale"`
	Seed                  *int     `json:"seed"`
	Loudness              *float64 `json:"loudness"`
	Quality               *float64 `json:"quality"`
	ShouldEnhance         *bool    `json:"should_enhance"`
	ReferenceAudio        string   `json:"reference_audio_base64"`
	PromptStrength        *float64 `json:"prompt_strength"`
}

// designModel resolves the model choice, defaulting to the current one.
func designModel(raw string) (string, error) {
	model := strings.TrimSpace(raw)
	switch model {
	case "":
		return designDefaultModel, nil
	case designModelV3, designModelV2, designModelFish:
		return model, nil
	}
	return "", errors.New("不支持这个生成模型，请用默认设置")
}

func validateFishDesignBody(body designPreviewBody) error {
	if body.ReferenceAudio != "" {
		return errors.New("Fish 音色设计不支持参考音频，请只使用文字描述")
	}
	if body.Quality != nil || body.Loudness != nil || body.ShouldEnhance != nil || body.PromptStrength != nil {
		return errors.New("当前 Fish 音色设计不支持这些 ElevenLabs 选项，请使用默认设置")
	}
	if len([]rune(strings.TrimSpace(body.ReferenceText))) > 300 {
		return errors.New("试听台词太长了，请控制在 300 字以内")
	}
	if body.Language != "" && !designLanguagePattern.MatchString(strings.TrimSpace(body.Language)) {
		return errors.New("语言格式不正确")
	}
	if body.N != nil && (*body.N < 1 || *body.N > 4) {
		return errors.New("试听数量必须在 1 到 4 之间")
	}
	if body.Speed != nil && (*body.Speed <= 0 || *body.Speed > 3) {
		return errors.New("语速必须大于 0 且不超过 3")
	}
	if body.NumStep != nil && (*body.NumStep < 1 || *body.NumStep > 128) {
		return errors.New("生成步数必须在 1 到 128 之间")
	}
	if body.GuidanceScale != nil && *body.GuidanceScale < 0 {
		return errors.New("描述强度不能为负数")
	}
	if body.InstructGuidanceScale != nil && *body.InstructGuidanceScale < 0 {
		return errors.New("指令强度不能为负数")
	}
	return nil
}

// designReferenceAudio checks an inline reference clip and returns it without
// the optional data-URL prefix.
func designReferenceAudio(raw, model string) (string, error) {
	audio := strings.TrimSpace(raw)
	if audio == "" {
		return "", nil
	}
	if model != designModelV3 {
		return "", errors.New("参考音频只能配合 v3 模型使用，请把模型切到 v3")
	}
	if marker := "base64,"; strings.HasPrefix(audio, "data:") {
		index := strings.Index(audio, marker)
		if index < 0 {
			return "", errors.New("参考音频读取失败，请换一段录音再试")
		}
		audio = audio[index+len(marker):]
	}
	// Base64 turns three bytes into four characters, so this bound rejects an
	// obviously oversized clip before it is decoded; the exact size is checked
	// on the decoded bytes below.
	maxEncoded := int64((designReferenceMaxBytes+2)/3) * 4
	if int64(len(audio)) > maxEncoded {
		return "", fmt.Errorf("参考音频太大了，请换一段 %d MB 以内的录音（10 秒到 1 分钟最合适）", designReferenceMaxBytes>>20)
	}
	decoded, err := base64.StdEncoding.DecodeString(audio)
	if err != nil {
		return "", errors.New("参考音频读取失败，请换一段录音再试")
	}
	if len(decoded) == 0 {
		return "", errors.New("参考音频读取失败，请换一段录音再试")
	}
	if len(decoded) > designReferenceMaxBytes {
		return "", fmt.Errorf("参考音频太大了，请换一段 %d MB 以内的录音（10 秒到 1 分钟最合适）", designReferenceMaxBytes>>20)
	}
	return audio, nil
}

func normalizeDesignSaveAudio(raw string) (string, error) {
	audio := strings.TrimSpace(raw)
	if audio == "" {
		return "", nil
	}
	if marker := "base64,"; strings.HasPrefix(audio, "data:") {
		index := strings.Index(audio, marker)
		if index < 0 {
			return "", errors.New("试听音频读取失败，请重新生成一次")
		}
		audio = audio[index+len(marker):]
	}
	maxEncoded := int64((designReferenceMaxBytes+2)/3) * 4
	if int64(len(audio)) > maxEncoded {
		return "", fmt.Errorf("试听音频太大了，请控制在 %d MB 以内", designReferenceMaxBytes>>20)
	}
	decoded, err := base64.StdEncoding.DecodeString(audio)
	if err != nil || len(decoded) == 0 || len(decoded) > designReferenceMaxBytes {
		return "", errors.New("试听音频读取失败，请重新生成一次")
	}
	return audio, nil
}

func normalizeDesignDescription(raw string) (string, error) {
	text := strings.TrimSpace(raw)
	runes := []rune(text)
	if len(runes) < designDescriptionMin {
		return "", fmt.Errorf("先用一句话描述想要的声音（至少 %d 个字），比如：低沉温柔的深夜电台男声", designDescriptionMin)
	}
	if len(runes) > 1000 {
		return "", errors.New("描述太长了，请控制在 1000 字以内")
	}
	if len(runes) < 20 {
		text += designDescriptionPad
	}
	return text, nil
}

// requireOfficialDesignGroup keeps the feature where the result can be used:
// a design voice lives on the official account and only the official group
// synthesizes those voices.
func requireOfficialDesignGroup(c *gin.Context) bool {
	if model.IsOfficialVoiceGroup(effectiveVoiceGroup(c)) {
		return true
	}
	common.ApiErrorMsg(c, "一句话生成用的是官方账号（会占一个官方名额），只能给 语音-官方 分组用：先把令牌分组换成 语音-官方 再来。")
	return false
}

// designPreviewBudget reports previews used in the last day and writes the
// refusal itself. Preview generation spends official credits without leaving a
// voice behind, so it is rationed before the request reaches the account.
func designPreviewBudget(c *gin.Context, userId int, now int64) (int64, bool) {
	used, err := model.CountVoiceCloneOpsSinceKind(userId, model.VoiceCloneOpDesignPreview, now-24*60*60)
	if err != nil {
		common.ApiErrorMsg(c, "试听记录读不出来，请稍后再试")
		return 0, false
	}
	if used >= designPreviewDailyLimit {
		common.ApiErrorMsg(c, fmt.Sprintf(
			"今天已经生成过 %d 次试听了，明天再来；先把喜欢的那条保存成音色，别浪费名额。",
			designPreviewDailyLimit,
		))
		return used, false
	}
	return used, true
}

// PreviewUserDesignVoice generates up to three voice previews from one
// sentence. Nothing is saved: the caller picks one and CreateUserDesignVoice
// makes it permanent.
func PreviewUserDesignVoice(c *gin.Context) {
	if !requireOfficialDesignGroup(c) {
		return
	}
	var body designPreviewBody
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "请先用一句话描述想要的声音")
		return
	}
	description, err := normalizeDesignDescription(body.Description)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	modelId, err := designModel(body.Model)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if modelId == designModelFish {
		if err := validateFishDesignBody(body); err != nil {
			common.ApiErrorMsg(c, err.Error())
			return
		}
	}
	reference, err := designReferenceAudio(body.ReferenceAudio, modelId)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	// The provider rejects prompt_strength on its own, so a strength without a
	// clip is treated as a stale form rather than sent to fail upstream.
	var promptStrength *float64
	if body.PromptStrength != nil && reference != "" {
		strength := *body.PromptStrength
		if strength < 0 || strength > 1 {
			common.ApiErrorMsg(c, "参考音频的影响力度要在 0 到 1 之间")
			return
		}
		promptStrength = &strength
	}
	// `quality` only exists on v2; upstream answers 400 for v3.
	if body.Quality != nil && modelId != designModelV2 {
		common.ApiErrorMsg(c, "声音质量这个选项只有 v2 模型有，请把模型切到 v2")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	userId := c.GetInt("id")
	now := common.GetTimestamp()
	used, ok := designPreviewBudget(c, userId, now)
	if !ok {
		return
	}
	payload, err := common.Marshal(designPayload(description, modelId, body, reference, promptStrength))
	if err != nil {
		common.ApiErrorMsg(c, "试听没生成出来，请稍后再试")
		return
	}
	status, response, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, "/v1/text-to-voice/design", payload, "application/json")
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			common.ApiErrorMsg(c, "生成超时了，请稍后再点一次（试听次数不会重复扣）")
			return
		}
		common.ApiErrorMsg(c, "试听没生成出来，请稍后再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, response))
		return
	}
	if err := model.RecordVoiceCloneOp(userId, "", model.VoiceCloneOpDesignPreview, model.OfficialCloneGroup, now); err != nil {
		common.SysError("failed to record design preview: " + err.Error())
	}
	var previews struct {
		Previews []any `json:"previews"`
	}
	_ = common.Unmarshal(response, &previews)
	common.ApiSuccess(c, gin.H{
		"previews":      previews.Previews,
		"description":   description,
		"model_id":      modelId,
		"previews_left": designPreviewDailyLimit - used - 1,
	})
}

// designPayload assembles the adapter request. The adapter owns the parameter
// rules; this only forwards what the caller actually chose so an unset knob
// keeps the provider's own default.
func designPayload(description, modelId string, body designPreviewBody, reference string, promptStrength *float64) map[string]any {
	payload := map[string]any{
		"voice_description": description,
		"model_id":          modelId,
	}
	if reference != "" {
		payload["reference_audio_base64"] = reference
	}
	if promptStrength != nil {
		payload["prompt_strength"] = *promptStrength
	}
	if body.GuidanceScale != nil {
		payload["guidance_scale"] = *body.GuidanceScale
	}
	if body.Seed != nil {
		payload["seed"] = *body.Seed
	}
	if body.Loudness != nil {
		payload["loudness"] = *body.Loudness
	}
	if body.Quality != nil {
		payload["quality"] = *body.Quality
	}
	if body.ShouldEnhance != nil {
		payload["should_enhance"] = *body.ShouldEnhance
	}
	if body.ReferenceText != "" {
		payload["reference_text"] = body.ReferenceText
	}
	if body.Language != "" {
		payload["language"] = body.Language
	}
	if body.N != nil {
		payload["n"] = *body.N
	}
	if body.Speed != nil {
		payload["speed"] = *body.Speed
	}
	if body.NumStep != nil {
		payload["num_step"] = *body.NumStep
	}
	if body.InstructGuidanceScale != nil {
		payload["instruct_guidance_scale"] = *body.InstructGuidanceScale
	}
	return payload
}

// PreviewUserRemixVoice generates previews that transform one of the caller's
// own official voices: same person, different age, tone, accent or energy,
// without a new recording. Saving reuses CreateUserDesignVoice.
func PreviewUserRemixVoice(c *gin.Context) {
	if !requireOfficialDesignGroup(c) {
		return
	}
	var body struct {
		VoiceId        string   `json:"voice_id"`
		Description    string   `json:"description"`
		GuidanceScale  *float64 `json:"guidance_scale"`
		Seed           *int     `json:"seed"`
		Loudness       *float64 `json:"loudness"`
		PromptStrength *float64 `json:"prompt_strength"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "先选一个要改造的音色，再写一句想要的变化")
		return
	}
	sourceId := strings.TrimSpace(body.VoiceId)
	if sourceId == "" {
		common.ApiErrorMsg(c, "先选一个要改造的音色")
		return
	}
	description, err := normalizeDesignDescription(body.Description)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if body.PromptStrength != nil && (*body.PromptStrength < 0 || *body.PromptStrength > 1) {
		common.ApiErrorMsg(c, "参考音频的影响力度要在 0 到 1 之间")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	userId := c.GetInt("id")
	now := common.GetTimestamp()
	used, ok := designPreviewBudget(c, userId, now)
	if !ok {
		return
	}
	previews, err := remixOfficialVoice(
		c.Request.Context(),
		channel,
		userId,
		c.GetInt("role") >= common.RoleAdminUser,
		sourceId,
		description,
		designExtrasOf(body.GuidanceScale, body.Seed, body.Loudness, body.PromptStrength),
	)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if err := model.RecordVoiceCloneOp(userId, "", model.VoiceCloneOpDesignPreview, model.OfficialCloneGroup, now); err != nil {
		common.SysError("failed to record remix preview: " + err.Error())
	}
	common.ApiSuccess(c, gin.H{
		"previews":      previews,
		"description":   description,
		"previews_left": designPreviewDailyLimit - used - 1,
	})
}

// designExtras is the set of optional knobs both design and remix forward. It
// exists so the two handlers cannot drift apart in how they name the fields.
type designExtras struct {
	GuidanceScale  *float64
	Seed           *int
	Loudness       *float64
	PromptStrength *float64
}

func designExtrasOf(guidance *float64, seed *int, loudness *float64, strength *float64) designExtras {
	return designExtras{GuidanceScale: guidance, Seed: seed, Loudness: loudness, PromptStrength: strength}
}

// remixOfficialVoice validates the source and asks the account for previews.
// Only the caller's own official voices are eligible: the account answers for
// any voice it holds, so ownership must be checked here rather than upstream.
func remixOfficialVoice(ctx context.Context, channel *model.Channel, userId int, isAdmin bool, sourceId, description string, extras designExtras) ([]any, error) {
	record, err := model.GetUserVoiceByVoiceId(sourceId)
	if err != nil {
		return nil, errors.New("音色记录读不出来，请刷新页面再试")
	}
	if record == nil || record.Engine != model.VoiceEngineOfficial {
		return nil, errors.New("只能改造你自己在官方账号上的音色（录音克隆或一句话生成的）")
	}
	if record.UserId != userId && !isAdmin {
		return nil, errors.New("只能改造你自己创建的音色")
	}
	if record.Status != model.VoiceStatusDone {
		return nil, errors.New("这个音色已经收起了，先点「启用」再改造")
	}
	request := map[string]any{
		"voice_id":          upstreamIdOf(record),
		"voice_description": description,
	}
	if extras.GuidanceScale != nil {
		request["guidance_scale"] = *extras.GuidanceScale
	}
	if extras.Seed != nil {
		request["seed"] = *extras.Seed
	}
	if extras.Loudness != nil {
		request["loudness"] = *extras.Loudness
	}
	if extras.PromptStrength != nil {
		request["prompt_strength"] = *extras.PromptStrength
	}
	payload, err := common.Marshal(request)
	if err != nil {
		return nil, errors.New("试听没生成出来，请稍后再试")
	}
	status, response, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/text-to-voice/remix", payload, "application/json")
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, errors.New("生成超时了，请稍后再点一次（试听次数不会重复扣）")
		}
		return nil, errors.New("试听没生成出来，请稍后再试")
	}
	if status < 200 || status >= 300 {
		return nil, errors.New(upstreamVoiceMessage(status, response))
	}
	var previews struct {
		Previews []any `json:"previews"`
	}
	_ = common.Unmarshal(response, &previews)
	return previews.Previews, nil
}

// CreateUserDesignVoice saves one preview as a permanent voice the caller owns.
func CreateUserDesignVoice(c *gin.Context) {
	if !requireOfficialDesignGroup(c) {
		return
	}
	var body struct {
		Name             string `json:"name"`
		Description      string `json:"description"`
		GeneratedVoiceId string `json:"generated_voice_id"`
		Language         string `json:"language"`
		AudioBase64      string `json:"audio_base64"`
		ReferenceText    string `json:"reference_text"`
		DesignSignature  string `json:"design_signature"`
		DesignAccountID  string `json:"design_account_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "试听数据不完整，请重新生成一次")
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		common.ApiErrorMsg(c, "先给这个音色起个名字")
		return
	}
	if len([]rune(name)) > maxOfficialCloneNameRunes {
		common.ApiErrorMsg(c, fmt.Sprintf("音色名字最多 %d 个字，请改短一点", maxOfficialCloneNameRunes))
		return
	}
	description, err := normalizeDesignDescription(body.Description)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	generated := strings.TrimSpace(body.GeneratedVoiceId)
	if !designGeneratedIDPattern.MatchString(generated) {
		common.ApiErrorMsg(c, "这条试听已经失效了，请重新生成一次")
		return
	}
	language := strings.TrimSpace(body.Language)
	if language != "" && !designLanguagePattern.MatchString(language) {
		language = ""
	}
	audio, err := normalizeDesignSaveAudio(body.AudioBase64)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	record, err := createDesignVoice(
		c.Request.Context(),
		channel,
		c.GetInt("id"),
		c.GetInt("role") >= common.RoleAdminUser,
		name,
		description,
		generated,
		language,
		audio,
		strings.TrimSpace(body.ReferenceText),
		strings.TrimSpace(body.DesignSignature),
		strings.TrimSpace(body.DesignAccountID),
	)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	common.ApiSuccess(c, officialCloneView(record))
}

// createDesignVoice spends a slot and one monthly create, then saves the
// generated voice. It mirrors createOfficialClone: the reservation runs under
// the same lock, and a record that cannot be stored takes the upstream voice
// back so a slot is never leaked.
func createDesignVoice(ctx context.Context, channel *model.Channel, userId int, isAdmin bool, name, description, generated, language, audio, referenceText, designSignature, designAccountID string) (*model.UserVoice, error) {
	ctx = context.WithoutCancel(ctx)
	officialCloneMu.Lock()
	defer officialCloneMu.Unlock()

	quota, err := reserveOfficialCloneSlot(ctx, channel, userId, model.VoiceCloneOpCreate, isAdmin, "")
	if err != nil {
		return nil, err
	}
	request := map[string]string{
		"voice_name":         name,
		"voice_description":  description,
		"generated_voice_id": generated,
	}
	if audio != "" {
		request["audio_base64"] = audio
	}
	if referenceText != "" {
		request["reference_text"] = referenceText
	}
	if designSignature != "" {
		request["design_signature"] = designSignature
	}
	if designAccountID != "" {
		request["design_account_id"] = designAccountID
	}
	if language != "" {
		request["language"] = language
	}
	payload, err := common.Marshal(request)
	if err != nil {
		return nil, errors.New("保存没成功，请稍后再试")
	}
	status, response, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/text-to-voice", payload, "application/json")
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, errors.New("保存超时了：上游可能已经建好。请先刷新「自定义音色」看看有没有出现，确认没有再点一次（重复提交会再占一次名额）")
		}
		return nil, errors.New("保存没成功，请稍后再试")
	}
	if status < 200 || status >= 300 {
		return nil, officialCloneAdapterError(status, response, quota)
	}
	var created struct {
		VoiceId string `json:"voice_id"`
	}
	if err := common.Unmarshal(response, &created); err != nil || strings.TrimSpace(created.VoiceId) == "" {
		return nil, errors.New("保存后返回异常，请过几分钟到音色列表查看")
	}
	now := common.GetTimestamp()
	record := &model.UserVoice{
		UserId:          userId,
		VoiceId:         created.VoiceId,
		VoiceName:       name,
		Status:          model.VoiceStatusDone,
		Visibility:      model.VoiceVisibilityPrivate,
		Engine:          model.VoiceEngineOfficial,
		Group:           channel.Group,
		Source:          model.VoiceSourceDesign,
		UpstreamVoiceId: created.VoiceId,
		LanguageTag:     language,
		LastUsedAt:      now,
	}
	if err := model.CreateOfficialClone(record, now); err != nil {
		common.SysError("failed to record design voice: " + err.Error())
		path := "/v1/official-clones/" + url.PathEscape(created.VoiceId) + "?upstream_voice_id=" + url.QueryEscape(created.VoiceId)
		if status, _, err := voiceAdapterRequest(ctx, channel, http.MethodDelete, path, nil, ""); err != nil || status < 200 || status >= 300 {
			common.SysError("failed to remove unrecorded design voice " + created.VoiceId)
		}
		return nil, errors.New("音色没保存成功，请重新生成一次")
	}
	return record, nil
}
