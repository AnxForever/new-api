package model

import (
	"errors"

	"gorm.io/gorm"
)

// UserVoice records who cloned a voice. The upstream voice library is shared by
// the whole relay (one Vibi account), so ownership only decides who may retry
// or delete a cloned voice; every user can still pick it for synthesis.
type UserVoice struct {
	Id          int    `json:"id" gorm:"primaryKey"`
	UserId      int    `json:"user_id" gorm:"index;not null"`
	VoiceId     string `json:"voice_id" gorm:"type:varchar(64);uniqueIndex;not null"`
	VoiceName   string `json:"voice_name" gorm:"type:varchar(128)"`
	LanguageTag string `json:"language_tag" gorm:"type:varchar(64)"`
	Gender      string `json:"gender" gorm:"type:varchar(16)"`
	Status      string `json:"status" gorm:"type:varchar(32)"`
	CreatedAt   int64  `json:"created_at" gorm:"autoCreateTime"`
}

func (UserVoice) TableName() string {
	return "user_voices"
}

func CreateUserVoice(voice *UserVoice) error {
	return DB.Create(voice).Error
}

func GetUserVoiceByVoiceId(voiceId string) (*UserVoice, error) {
	var voice UserVoice
	err := DB.Where("voice_id = ?", voiceId).First(&voice).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &voice, nil
}

func UpdateUserVoiceStatus(voiceId string, status string) error {
	return DB.Model(&UserVoice{}).Where("voice_id = ?", voiceId).Update("status", status).Error
}

func DeleteUserVoiceRecord(voiceId string) error {
	return DB.Where("voice_id = ?", voiceId).Delete(&UserVoice{}).Error
}
