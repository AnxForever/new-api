package model

import (
	"errors"
	"strings"

	"gorm.io/gorm"
)

// VoiceProfile is one saved "how this character should sound" preset. Chat
// clients only send a model, a voice and sometimes a speed, so the rest of the
// tuning (stability, similarity, style, audio effects, pronunciation) is lost
// when a user moves between devices or clients. A profile keeps that tuning on
// the account, keyed by the voice the client already sends.
//
// Only the profile marked default for its user/group/voice is applied by the
// relay, so a user can keep alternative presets without every request picking
// one at random.
type VoiceProfile struct {
	Id      string `json:"id" gorm:"type:varchar(36);primaryKey"`
	UserId  int    `json:"user_id" gorm:"not null;index:idx_voice_profile_user_voice,priority:1"`
	Name    string `json:"name" gorm:"type:varchar(64);not null"`
	VoiceId string `json:"voice_id" gorm:"type:varchar(128);not null;index:idx_voice_profile_user_voice,priority:2"`
	Group   string `json:"group" gorm:"column:voice_group;type:varchar(64);not null;default:'';index:idx_voice_profile_user_voice,priority:3"`
	Model   string `json:"model" gorm:"type:varchar(64);not null;default:''"`
	// Settings/Effects/DictionaryIds are JSON documents in the same snake_case
	// shape as the speech API, so the relay can attach them to a request
	// without translating keys.
	Settings      string `json:"settings" gorm:"type:text"`
	Effects       string `json:"effects" gorm:"type:text"`
	DictionaryIds string `json:"dictionary_ids" gorm:"type:text"`
	Tags          string `json:"tags" gorm:"type:varchar(200);not null;default:''"`
	IsDefault     bool   `json:"is_default" gorm:"not null"`
	CreatedAt     int64  `json:"created_at" gorm:"autoCreateTime"`
	UpdatedAt     int64  `json:"updated_at" gorm:"autoUpdateTime"`
}

func (VoiceProfile) TableName() string {
	return "voice_profiles"
}

var ErrVoiceProfileNotFound = errors.New("voice profile not found")

func ListVoiceProfiles(userId int) ([]VoiceProfile, error) {
	profiles := make([]VoiceProfile, 0)
	err := DB.Where("user_id = ?", userId).
		Order("is_default DESC").Order("updated_at DESC").Order("id DESC").
		Find(&profiles).Error
	return profiles, err
}

func GetVoiceProfile(userId int, id string) (*VoiceProfile, error) {
	var profile VoiceProfile
	err := DB.Where("id = ? AND user_id = ?", id, userId).Take(&profile).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrVoiceProfileNotFound
	}
	if err != nil {
		return nil, err
	}
	return &profile, nil
}

func CountVoiceProfiles(userId int) (int64, error) {
	var count int64
	err := DB.Model(&VoiceProfile{}).Where("user_id = ?", userId).Count(&count).Error
	return count, err
}

func CreateVoiceProfile(profile *VoiceProfile) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		if profile.IsDefault {
			if err := clearDefaultVoiceProfiles(tx, profile.UserId, profile.VoiceId, profile.Group, profile.Id); err != nil {
				return err
			}
		}
		return tx.Create(profile).Error
	})
}

// UpdateVoiceProfile only writes the columns a caller may edit, and scopes the
// query by user_id so a guessed id cannot change someone else's preset.
func UpdateVoiceProfile(profile *VoiceProfile) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		if profile.IsDefault {
			if err := clearDefaultVoiceProfiles(tx, profile.UserId, profile.VoiceId, profile.Group, profile.Id); err != nil {
				return err
			}
		}
		result := tx.Model(&VoiceProfile{}).
			Where("id = ? AND user_id = ?", profile.Id, profile.UserId).
			Updates(map[string]any{
				"name":           profile.Name,
				"voice_id":       profile.VoiceId,
				"voice_group":    profile.Group,
				"model":          profile.Model,
				"settings":       profile.Settings,
				"effects":        profile.Effects,
				"dictionary_ids": profile.DictionaryIds,
				"tags":           profile.Tags,
				"is_default":     profile.IsDefault,
				"updated_at":     profile.UpdatedAt,
			})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return ErrVoiceProfileNotFound
		}
		return nil
	})
}

func DeleteVoiceProfile(userId int, id string) (bool, error) {
	result := DB.Where("id = ? AND user_id = ?", id, userId).Delete(&VoiceProfile{})
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected > 0, nil
}

// GetDefaultVoiceProfile is the hot-path lookup behind speech defaults. It
// stays a single indexed read and returns nil when the user has no default for
// this exact voice/group, which is the common case.
func GetDefaultVoiceProfile(userId int, group, voiceId string) (*VoiceProfile, error) {
	voiceId = strings.TrimSpace(voiceId)
	if userId <= 0 || voiceId == "" {
		return nil, nil
	}
	var profile VoiceProfile
	err := DB.Where("user_id = ? AND voice_group = ? AND voice_id = ? AND is_default = ?", userId, group, voiceId, true).
		Order("updated_at DESC").Order("id DESC").Take(&profile).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &profile, nil
}

// clearDefaultVoiceProfiles enforces one default per user/group/voice without
// a unique partial index, which SQLite and MySQL would spell differently.
func clearDefaultVoiceProfiles(tx *gorm.DB, userId int, voiceId, group, exceptId string) error {
	return tx.Model(&VoiceProfile{}).
		Where("user_id = ? AND voice_id = ? AND voice_group = ? AND id <> ?", userId, voiceId, group, exceptId).
		Update("is_default", false).Error
}
