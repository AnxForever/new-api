package controller

import (
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const (
	voiceNameRunes         = 64
	voiceIdRunes           = 128
	voiceGroupRunes        = 64
	voiceModelRunes        = 64
	voiceProfileTagsRunes  = 200
	voiceProfileMaxPerUser = 50
	voiceMaxDicts          = 10
)

type voiceProfileRequest struct {
	Name          string          `json:"name"`
	VoiceId       string          `json:"voice_id"`
	Group         string          `json:"group"`
	Model         string          `json:"model"`
	Settings      json.RawMessage `json:"settings"`
	Effects       json.RawMessage `json:"effects"`
	DictionaryIds []string        `json:"dictionary_ids"`
	Tags          string          `json:"tags"`
	IsDefault     bool            `json:"is_default"`
}

// voiceProfileView returns the JSON documents as objects. The table stores the
// same documents as text so the relay can attach them byte-for-byte.
type voiceProfileView struct {
	Id            string          `json:"id"`
	Name          string          `json:"name"`
	VoiceId       string          `json:"voice_id"`
	Group         string          `json:"group"`
	Model         string          `json:"model"`
	Settings      json.RawMessage `json:"settings"`
	Effects       json.RawMessage `json:"effects"`
	DictionaryIds []string        `json:"dictionary_ids"`
	Tags          string          `json:"tags"`
	IsDefault     bool            `json:"is_default"`
	CreatedAt     int64           `json:"created_at"`
	UpdatedAt     int64           `json:"updated_at"`
}

func voiceProfileViewOf(profile *model.VoiceProfile) voiceProfileView {
	view := voiceProfileView{
		Id:        profile.Id,
		Name:      profile.Name,
		VoiceId:   profile.VoiceId,
		Group:     profile.Group,
		Model:     profile.Model,
		Tags:      profile.Tags,
		IsDefault: profile.IsDefault,
		CreatedAt: profile.CreatedAt,
		UpdatedAt: profile.UpdatedAt,
		Settings:  json.RawMessage("{}"),
		Effects:   json.RawMessage("{}"),
	}
	if strings.TrimSpace(profile.Settings) != "" {
		view.Settings = json.RawMessage(profile.Settings)
	}
	if strings.TrimSpace(profile.Effects) != "" {
		view.Effects = json.RawMessage(profile.Effects)
	}
	view.DictionaryIds = []string{}
	if strings.TrimSpace(profile.DictionaryIds) != "" {
		_ = common.UnmarshalJsonStr(profile.DictionaryIds, &view.DictionaryIds)
	}
	return view
}

// normalizeVoiceText keeps a stored label to one printable line. Voice ids
// and names are user input and end up in error text, so control characters
// would break the sentence around them.
func normalizeVoiceText(raw string, limit int) string {
	text := strings.TrimSpace(raw)
	text = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, text)
	if utf8.RuneCountInString(text) > limit {
		text = string([]rune(text)[:limit])
	}
	return text
}

// normalizeVoiceSettings validates provider tuning against the same
// ranges the speech adapter enforces, so a saved profile can never make every
// later request fail validation.
func normalizeVoiceSettings(raw json.RawMessage) (string, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return "{}", nil
	}
	var input map[string]any
	if err := common.Unmarshal(raw, &input); err != nil {
		return "", errors.New("音色设置的格式不对，请刷新页面后重试")
	}
	clean := map[string]any{}
	for _, key := range []string{"stability", "similarity_boost", "style", "clone_strength"} {
		value, ok := input[key]
		if !ok {
			continue
		}
		number, ok := voiceFloat(value)
		if !ok || number < 0 || number > 1 {
			return "", errors.New("稳定性、相似度、风格强度和克隆强度都必须在 0 到 1 之间")
		}
		clean[key] = math.Round(number*1000) / 1000
	}
	if value, ok := input["use_speaker_boost"]; ok {
		if flag, isBool := value.(bool); isBool {
			clean["use_speaker_boost"] = flag
		}
	}
	if value, ok := input["speed"]; ok {
		number, isNumber := voiceFloat(value)
		if !isNumber {
			return "", errors.New("语速必须是数字")
		}
		// The adapter clamps narrower per provider; storing the shared range
		// keeps the profile usable if the voice later moves between groups.
		clean["speed"] = math.Round(math.Min(2, math.Max(0.5, number))*1000) / 1000
	}
	if value, ok := input["pitch"]; ok {
		number, isNumber := voiceFloat(value)
		if !isNumber || number < -12 || number > 12 {
			return "", errors.New("音调必须在 -12 到 12 之间")
		}
		clean["pitch"] = int(math.Round(number))
	}
	if value, ok := input["vol"]; ok {
		number, isNumber := voiceFloat(value)
		if !isNumber || number < 0.01 || number > 10 {
			return "", errors.New("音量必须在 0.01 到 10 之间")
		}
		clean["vol"] = math.Round(number*1000) / 1000
	}
	if len(clean) == 0 {
		return "{}", nil
	}
	encoded, err := common.Marshal(clean)
	if err != nil {
		return "", errors.New("音色设置保存失败")
	}
	return string(encoded), nil
}

func voiceFloat(value any) (float64, bool) {
	number, ok := value.(float64)
	if !ok {
		return 0, false
	}
	if math.IsNaN(number) || math.IsInf(number, 0) {
		return 0, false
	}
	return number, true
}

// normalizeVoiceEffects mirrors the adapter's audio_effects whitelist.
// Unknown keys are dropped rather than stored, so a profile cannot smuggle
// arbitrary upstream fields.
func normalizeVoiceEffects(raw json.RawMessage) (string, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return "{}", nil
	}
	var input map[string]any
	if err := common.Unmarshal(raw, &input); err != nil {
		return "", errors.New("音频效果的格式不对，请刷新页面后重试")
	}
	clean := map[string]any{}
	for _, key := range []string{"filter_preset_id", "environment_id", "background_noise_id"} {
		value, ok := input[key]
		if !ok {
			continue
		}
		text, isString := value.(string)
		text = strings.TrimSpace(text)
		if !isString || text == "" || utf8.RuneCountInString(text) > 64 {
			return "", errors.New("音频效果编号不对，请从目录里重新选择")
		}
		clean[key] = text
	}
	for _, key := range []string{"distance", "send_level"} {
		value, ok := input[key]
		if !ok {
			continue
		}
		number, isNumber := voiceFloat(value)
		if !isNumber || number < 0 || number > 1 {
			return "", errors.New("音频效果的强度必须在 0 到 1 之间")
		}
		clean[key] = math.Round(number*1000) / 1000
	}
	if value, ok := input["pan"]; ok {
		number, isNumber := voiceFloat(value)
		if !isNumber || number < -1 || number > 1 {
			return "", errors.New("声像必须在 -1 到 1 之间")
		}
		clean["pan"] = math.Round(number*1000) / 1000
	}
	if len(clean) == 0 {
		return "{}", nil
	}
	encoded, err := common.Marshal(clean)
	if err != nil {
		return "", errors.New("音频效果保存失败")
	}
	return string(encoded), nil
}

func normalizeVoiceDictionaryIds(userId int, raw []string) (string, error) {
	if len(raw) > voiceMaxDicts {
		return "", errors.New("一个档案最多关联 10 本发音词典")
	}
	cleaned := make([]string, 0, len(raw))
	seen := map[string]bool{}
	for _, item := range raw {
		dictId := strings.TrimSpace(item)
		if dictId == "" || seen[dictId] {
			continue
		}
		if !voiceDictIdPattern.MatchString(dictId) {
			return "", errors.New("发音词典编号不对，请刷新页面后重新选择")
		}
		seen[dictId] = true
		cleaned = append(cleaned, dictId)
	}
	if len(cleaned) == 0 {
		return "[]", nil
	}
	if err := model.VerifyUserPronunciationDicts(userId, cleaned); err != nil {
		return "", errors.New("找不到这些发音词典：请刷新页面后重新选择自己的词典")
	}
	encoded, err := common.Marshal(cleaned)
	if err != nil {
		return "", errors.New("发音词典保存失败")
	}
	return string(encoded), nil
}

var voiceDictIdPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{7,39}$`)

func voiceProfileFromRequest(c *gin.Context, existing *model.VoiceProfile, body *voiceProfileRequest) (*model.VoiceProfile, error) {
	userId := c.GetInt("id")
	name := normalizeVoiceText(body.Name, voiceNameRunes)
	if name == "" {
		return nil, errors.New("请给这个档案起个名字，比如「小夏·温柔」")
	}
	voiceId := normalizeVoiceText(body.VoiceId, voiceIdRunes)
	if voiceId == "" {
		return nil, errors.New("请先选择音色")
	}
	group := normalizeVoiceText(body.Group, voiceGroupRunes)
	modelName := normalizeVoiceText(body.Model, voiceModelRunes)
	settings, err := normalizeVoiceSettings(body.Settings)
	if err != nil {
		return nil, err
	}
	effects, err := normalizeVoiceEffects(body.Effects)
	if err != nil {
		return nil, err
	}
	dicts, err := normalizeVoiceDictionaryIds(userId, body.DictionaryIds)
	if err != nil {
		return nil, err
	}
	tags := normalizeVoiceText(body.Tags, voiceProfileTagsRunes)

	profile := &model.VoiceProfile{
		UserId:        userId,
		Name:          name,
		VoiceId:       voiceId,
		Group:         group,
		Model:         modelName,
		Settings:      settings,
		Effects:       effects,
		DictionaryIds: dicts,
		Tags:          tags,
		IsDefault:     body.IsDefault,
	}
	if existing != nil {
		profile.Id = existing.Id
		profile.CreatedAt = existing.CreatedAt
	} else {
		profile.Id = uuid.NewString()
	}
	return profile, nil
}

func ListVoiceProfiles(c *gin.Context) {
	profiles, err := model.ListVoiceProfiles(c.GetInt("id"))
	if err != nil {
		common.ApiErrorMsg(c, "读取语音档案失败，请刷新页面后重试")
		return
	}
	views := make([]voiceProfileView, 0, len(profiles))
	for i := range profiles {
		views = append(views, voiceProfileViewOf(&profiles[i]))
	}
	common.ApiSuccess(c, views)
}

func CreateVoiceProfile(c *gin.Context) {
	body := voiceProfileRequest{}
	if err := common.DecodeJson(c.Request.Body, &body); err != nil {
		common.ApiErrorMsg(c, "档案格式不对，请刷新页面后重试")
		return
	}
	count, err := model.CountVoiceProfiles(c.GetInt("id"))
	if err != nil {
		common.ApiErrorMsg(c, "读取语音档案失败，请刷新页面后重试")
		return
	}
	if count >= voiceProfileMaxPerUser {
		common.ApiErrorMsg(c, "语音档案数量已达上限（50 个），请先删除不用的档案")
		return
	}
	profile, err := voiceProfileFromRequest(c, nil, &body)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if err := model.CreateVoiceProfile(profile); err != nil {
		common.ApiErrorMsg(c, "保存语音档案失败，请稍后重试")
		return
	}
	common.ApiSuccess(c, voiceProfileViewOf(profile))
}

func UpdateVoiceProfile(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	existing, err := model.GetVoiceProfile(c.GetInt("id"), id)
	if err != nil {
		if errors.Is(err, model.ErrVoiceProfileNotFound) {
			common.ApiErrorMsg(c, "找不到这个语音档案，请刷新页面后重试")
			return
		}
		common.ApiErrorMsg(c, "读取语音档案失败，请刷新页面后重试")
		return
	}
	body := voiceProfileRequest{}
	if err := common.DecodeJson(c.Request.Body, &body); err != nil {
		common.ApiErrorMsg(c, "档案格式不对，请刷新页面后重试")
		return
	}
	profile, err := voiceProfileFromRequest(c, existing, &body)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	profile.UpdatedAt = common.GetTimestamp()
	if err := model.UpdateVoiceProfile(profile); err != nil {
		if errors.Is(err, model.ErrVoiceProfileNotFound) {
			common.ApiErrorMsg(c, "找不到这个语音档案，请刷新页面后重试")
			return
		}
		common.ApiErrorMsg(c, "保存语音档案失败，请稍后重试")
		return
	}
	common.ApiSuccess(c, voiceProfileViewOf(profile))
}

func DeleteVoiceProfile(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	deleted, err := model.DeleteVoiceProfile(c.GetInt("id"), id)
	if err != nil {
		common.ApiErrorMsg(c, "删除语音档案失败，请稍后重试")
		return
	}
	if !deleted {
		common.ApiErrorMsg(c, "找不到这个语音档案，请刷新页面后重试")
		return
	}
	common.ApiSuccess(c, nil)
}
