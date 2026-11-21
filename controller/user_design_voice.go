package controller

import (
	"context"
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
)

var (
	designGeneratedIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$`)
	// The preview carries the language it was generated in; keep only a plain
	// language tag so the picker can show it instead of "未知语言".
	designLanguagePattern = regexp.MustCompile(`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$`)
)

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
	if effectiveVoiceGroup(c) == model.OfficialCloneGroup {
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
	var body struct {
		Description string `json:"description"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "请先用一句话描述想要的声音")
		return
	}
	description, err := normalizeDesignDescription(body.Description)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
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
	payload, err := common.Marshal(map[string]string{"voice_description": description})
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
	if err := model.RecordVoiceCloneOp(userId, "", model.VoiceCloneOpDesignPreview, now); err != nil {
		common.SysError("failed to record design preview: " + err.Error())
	}
	var previews struct {
		Previews []any `json:"previews"`
	}
	_ = common.Unmarshal(response, &previews)
	common.ApiSuccess(c, gin.H{
		"previews":      previews.Previews,
		"description":   description,
		"previews_left": designPreviewDailyLimit - used - 1,
	})
}

// PreviewUserRemixVoice generates previews that transform one of the caller's
// own official voices: same person, different age, tone, accent or energy,
// without a new recording. Saving reuses CreateUserDesignVoice.
func PreviewUserRemixVoice(c *gin.Context) {
	if !requireOfficialDesignGroup(c) {
		return
	}
	var body struct {
		VoiceId     string `json:"voice_id"`
		Description string `json:"description"`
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
	)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if err := model.RecordVoiceCloneOp(userId, "", model.VoiceCloneOpDesignPreview, now); err != nil {
		common.SysError("failed to record remix preview: " + err.Error())
	}
	common.ApiSuccess(c, gin.H{
		"previews":      previews,
		"description":   description,
		"previews_left": designPreviewDailyLimit - used - 1,
	})
}

// remixOfficialVoice validates the source and asks the account for previews.
// Only the caller's own official voices are eligible: the account answers for
// any voice it holds, so ownership must be checked here rather than upstream.
func remixOfficialVoice(ctx context.Context, channel *model.Channel, userId int, isAdmin bool, sourceId, description string) ([]any, error) {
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
	payload, err := common.Marshal(map[string]string{
		"voice_id":          upstreamIdOf(record),
		"voice_description": description,
	})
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
func createDesignVoice(ctx context.Context, channel *model.Channel, userId int, isAdmin bool, name, description, generated, language string) (*model.UserVoice, error) {
	ctx = context.WithoutCancel(ctx)
	officialCloneMu.Lock()
	defer officialCloneMu.Unlock()

	quota, err := reserveOfficialCloneSlot(ctx, channel, userId, model.VoiceCloneOpCreate, isAdmin)
	if err != nil {
		return nil, err
	}
	payload, err := common.Marshal(map[string]string{
		"voice_name":         name,
		"voice_description":  description,
		"generated_voice_id": generated,
	})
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
