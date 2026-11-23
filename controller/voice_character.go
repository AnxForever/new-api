package controller

import (
	"encoding/json"
	"errors"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const voiceCharacterMaxPerUser = 50

type voiceCharacterRequest struct {
	Name          string          `json:"name"`
	VoiceId       string          `json:"voice_id"`
	Group         string          `json:"group"`
	Model         string          `json:"model"`
	Settings      json.RawMessage `json:"settings"`
	Effects       json.RawMessage `json:"effects"`
	DictionaryIds []string        `json:"dictionary_ids"`
}

type voiceCharacterView struct {
	Id            string          `json:"id"`
	Name          string          `json:"name"`
	VoiceId       string          `json:"voice_id"`
	Group         string          `json:"group"`
	Model         string          `json:"model"`
	Settings      json.RawMessage `json:"settings"`
	Effects       json.RawMessage `json:"effects"`
	DictionaryIds []string        `json:"dictionary_ids"`
	CreatedAt     int64           `json:"created_at"`
	UpdatedAt     int64           `json:"updated_at"`
}

func voiceCharacterViewOf(character *model.VoiceCharacter) voiceCharacterView {
	view := voiceCharacterView{
		Id:        character.Id,
		Name:      character.Name,
		VoiceId:   character.VoiceId,
		Group:     character.Group,
		Model:     character.Model,
		CreatedAt: character.CreatedAt,
		UpdatedAt: character.UpdatedAt,
		Settings:  json.RawMessage("{}"),
		Effects:   json.RawMessage("{}"),
	}
	if strings.TrimSpace(character.Settings) != "" {
		view.Settings = json.RawMessage(character.Settings)
	}
	if strings.TrimSpace(character.Effects) != "" {
		view.Effects = json.RawMessage(character.Effects)
	}
	view.DictionaryIds = []string{}
	if strings.TrimSpace(character.DictionaryIds) != "" {
		_ = common.UnmarshalJsonStr(character.DictionaryIds, &view.DictionaryIds)
	}
	return view
}

func voiceCharacterFromRequest(c *gin.Context, body *voiceCharacterRequest) (*model.VoiceCharacter, error) {
	userId := c.GetInt("id")
	name := normalizeVoiceText(body.Name, voiceNameRunes)
	if name == "" {
		return nil, errors.New("请给这个角色起个名字，比如「小夏」")
	}
	voiceId := normalizeVoiceText(body.VoiceId, voiceIdRunes)
	if voiceId == "" {
		return nil, errors.New("请先选择音色")
	}
	group := normalizeVoiceText(body.Group, voiceGroupRunes)
	if group == "" {
		return nil, errors.New("请先选择分组")
	}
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
	return &model.VoiceCharacter{
		Id:            uuid.NewString(),
		UserId:        userId,
		Name:          name,
		VoiceId:       voiceId,
		Group:         group,
		Model:         modelName,
		Settings:      settings,
		Effects:       effects,
		DictionaryIds: dicts,
	}, nil
}

func ListVoiceCharacters(c *gin.Context) {
	characters, err := model.ListVoiceCharacters(c.GetInt("id"))
	if err != nil {
		common.ApiErrorMsg(c, "读取角色音色失败，请刷新页面后重试")
		return
	}
	views := make([]voiceCharacterView, 0, len(characters))
	for i := range characters {
		views = append(views, voiceCharacterViewOf(&characters[i]))
	}
	common.ApiSuccess(c, views)
}

// SaveVoiceCharacter creates a character binding or updates the one that
// already carries this name, so saving again with the same name is how a user
// changes a character's voice.
func SaveVoiceCharacter(c *gin.Context) {
	body := voiceCharacterRequest{}
	if err := common.DecodeJson(c.Request.Body, &body); err != nil {
		common.ApiErrorMsg(c, "角色格式不对，请刷新页面后重试")
		return
	}
	character, err := voiceCharacterFromRequest(c, &body)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	existing, err := model.GetVoiceCharacterByName(character.UserId, character.Group, character.Name)
	if err != nil {
		common.ApiErrorMsg(c, "读取角色音色失败，请刷新页面后重试")
		return
	}
	if existing != nil {
		character.Id = existing.Id
		character.CreatedAt = existing.CreatedAt
	} else {
		count, err := model.CountVoiceCharacters(character.UserId)
		if err != nil {
			common.ApiErrorMsg(c, "读取角色音色失败，请刷新页面后重试")
			return
		}
		if count >= voiceCharacterMaxPerUser {
			common.ApiErrorMsg(c, "角色音色数量已达上限（50 个），请先删除不用的角色")
			return
		}
	}
	if err := model.SaveVoiceCharacter(character); err != nil {
		common.ApiErrorMsg(c, "保存角色音色失败，请稍后重试")
		return
	}
	common.ApiSuccess(c, voiceCharacterViewOf(character))
}

func DeleteVoiceCharacter(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	deleted, err := model.DeleteVoiceCharacter(c.GetInt("id"), id)
	if err != nil {
		common.ApiErrorMsg(c, "删除角色音色失败，请稍后重试")
		return
	}
	if !deleted {
		common.ApiErrorMsg(c, "找不到这个角色音色，请刷新页面后重试")
		return
	}
	common.ApiSuccess(c, nil)
}
