package model

import (
	"errors"
	"strings"

	"gorm.io/gorm"
)

// VoiceCharacter binds a name a user types in a chat client to one voice and
// its tuning. A chat client carries a single voice per request, so a group chat
// would speak every character in the same voice; sending the character name as
// the `voice` value lets the relay swap in the voice bound to that name.
//
// The name is scoped by user and group because the same character may speak
// through different upstream accounts (the official and third-party groups).
// NameKey is the lookup form: lower case with runs of whitespace collapsed, so
// "Xia  Summer" and "xia summer" reach the same row on every database, none of
// which compare varchar case-insensitively in the same way.
type VoiceCharacter struct {
	Id      string `json:"id" gorm:"type:varchar(36);primaryKey"`
	UserId  int    `json:"user_id" gorm:"not null;uniqueIndex:idx_voice_character_user_group_name,priority:1"`
	Name    string `json:"name" gorm:"type:varchar(64);not null"`
	NameKey string `json:"name_key" gorm:"type:varchar(64);not null;uniqueIndex:idx_voice_character_user_group_name,priority:3"`
	VoiceId string `json:"voice_id" gorm:"type:varchar(128);not null"`
	Group   string `json:"group" gorm:"column:voice_group;type:varchar(64);not null;default:'';uniqueIndex:idx_voice_character_user_group_name,priority:2"`
	Model   string `json:"model" gorm:"type:varchar(64);not null;default:''"`
	// Settings/Effects/DictionaryIds are JSON documents in the same snake_case
	// shape as the speech API, so the relay can attach them without translating
	// keys.
	Settings      string `json:"settings" gorm:"type:text"`
	Effects       string `json:"effects" gorm:"type:text"`
	DictionaryIds string `json:"dictionary_ids" gorm:"type:text"`
	CreatedAt     int64  `json:"created_at" gorm:"autoCreateTime"`
	UpdatedAt     int64  `json:"updated_at" gorm:"autoUpdateTime"`
}

func (VoiceCharacter) TableName() string {
	return "voice_characters"
}

var ErrVoiceCharacterNotFound = errors.New("voice character not found")

// VoiceCharacterNameKey is the form stored and queried for a name, so a client
// that adds a trailing space or changes letter case still reaches the binding.
func VoiceCharacterNameKey(name string) string {
	return strings.ToLower(strings.Join(strings.Fields(name), " "))
}

func ListVoiceCharacters(userId int) ([]VoiceCharacter, error) {
	characters := make([]VoiceCharacter, 0)
	err := DB.Where("user_id = ?", userId).
		Order("updated_at DESC").Order("id DESC").
		Find(&characters).Error
	return characters, err
}

func GetVoiceCharacter(userId int, id string) (*VoiceCharacter, error) {
	var character VoiceCharacter
	err := DB.Where("id = ? AND user_id = ?", id, userId).Take(&character).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrVoiceCharacterNotFound
	}
	if err != nil {
		return nil, err
	}
	return &character, nil
}

// GetVoiceCharacterByName is the speech hot-path lookup. It returns nil without
// an error when the caller has no binding for this name.
func GetVoiceCharacterByName(userId int, group, name string) (*VoiceCharacter, error) {
	nameKey := VoiceCharacterNameKey(name)
	if userId <= 0 || nameKey == "" {
		return nil, nil
	}
	var character VoiceCharacter
	err := DB.Where("user_id = ? AND voice_group = ? AND name_key = ?", userId, group, nameKey).
		Take(&character).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &character, nil
}

func CountVoiceCharacters(userId int) (int64, error) {
	var count int64
	err := DB.Model(&VoiceCharacter{}).Where("user_id = ?", userId).Count(&count).Error
	return count, err
}

// SaveVoiceCharacter creates the binding, or replaces the one already stored
// for the same user/group/name. Saving twice with the same name is how a user
// updates a character's voice, so it cannot be an error.
func SaveVoiceCharacter(character *VoiceCharacter) error {
	character.NameKey = VoiceCharacterNameKey(character.Name)
	return DB.Transaction(func(tx *gorm.DB) error {
		var existing VoiceCharacter
		err := tx.Where("user_id = ? AND voice_group = ? AND name_key = ?", character.UserId, character.Group, character.NameKey).
			Take(&existing).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return tx.Create(character).Error
		}
		if err != nil {
			return err
		}
		character.Id = existing.Id
		character.CreatedAt = existing.CreatedAt
		result := tx.Model(&VoiceCharacter{}).
			Where("id = ? AND user_id = ?", existing.Id, character.UserId).
			Updates(map[string]any{
				"name":           character.Name,
				"name_key":       character.NameKey,
				"voice_id":       character.VoiceId,
				"voice_group":    character.Group,
				"model":          character.Model,
				"settings":       character.Settings,
				"effects":        character.Effects,
				"dictionary_ids": character.DictionaryIds,
			})
		if result.Error != nil {
			return result.Error
		}
		return tx.Where("id = ? AND user_id = ?", existing.Id, character.UserId).Take(character).Error
	})
}

func DeleteVoiceCharacter(userId int, id string) (bool, error) {
	result := DB.Where("id = ? AND user_id = ?", id, userId).Delete(&VoiceCharacter{})
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected > 0, nil
}
