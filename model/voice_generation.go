package model

import (
	"errors"

	"gorm.io/gorm"
)

// VoiceGeneration is one saved speech clip. The audio itself lives on disk in
// the directory served by service.voiceHistoryDir; this row only carries the
// metadata so listings never load audio bytes.
type VoiceGeneration struct {
	Id           string `json:"id" gorm:"primaryKey;type:varchar(36)"`
	UserId       int    `json:"user_id" gorm:"index;not null"`
	Text         string `json:"text" gorm:"type:text;not null"`
	Model        string `json:"model" gorm:"type:varchar(128);not null"`
	VoiceId      string `json:"voice_id" gorm:"type:varchar(191)"`
	VoiceName    string `json:"voice_name" gorm:"type:varchar(191)"`
	SegmentIndex int    `json:"segment_index"`
	SegmentTotal int    `json:"segment_total"`
	MimeType     string `json:"mime_type" gorm:"type:varchar(64)"`
	SizeBytes    int64  `json:"size_bytes"`
	ShareToken   string `json:"share_token" gorm:"type:varchar(64);index"`
	CreatedAt    int64  `json:"created_at" gorm:"autoCreateTime;index"`
}

func (VoiceGeneration) TableName() string {
	return "voice_generations"
}

func CreateVoiceGeneration(record *VoiceGeneration) error {
	return DB.Create(record).Error
}

func ListVoiceGenerations(userId int, limit int) ([]VoiceGeneration, error) {
	var records []VoiceGeneration
	err := DB.Where("user_id = ?", userId).
		Order("created_at desc, id desc").
		Limit(limit).
		Find(&records).Error
	return records, err
}

// GetVoiceGeneration returns nil when the record does not exist or belongs to
// another user, so callers cannot distinguish "missing" from "not yours".
func GetVoiceGeneration(userId int, id string) (*VoiceGeneration, error) {
	var record VoiceGeneration
	err := DB.Where("id = ? AND user_id = ?", id, userId).First(&record).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &record, nil
}

func GetVoiceGenerationByShareToken(token string) (*VoiceGeneration, error) {
	var record VoiceGeneration
	err := DB.Where("share_token = ?", token).First(&record).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &record, nil
}

func UpdateVoiceGenerationShareToken(userId int, id string, token string) (bool, error) {
	result := DB.Model(&VoiceGeneration{}).
		Where("id = ? AND user_id = ?", id, userId).
		Update("share_token", token)
	return result.RowsAffected > 0, result.Error
}

func DeleteVoiceGeneration(userId int, id string) (bool, error) {
	result := DB.Where("id = ? AND user_id = ?", id, userId).
		Delete(&VoiceGeneration{})
	return result.RowsAffected > 0, result.Error
}

// PruneVoiceGenerations removes everything past the newest `keep` rows and
// returns the deleted rows so the caller can remove their audio files.
func PruneVoiceGenerations(userId int, keep int) ([]VoiceGeneration, error) {
	if keep < 1 {
		return nil, nil
	}
	var stale []VoiceGeneration
	err := DB.Where("user_id = ?", userId).
		Order("created_at desc, id desc").
		Offset(keep).
		Limit(100).
		Find(&stale).Error
	if err != nil || len(stale) == 0 {
		return nil, err
	}
	ids := make([]string, 0, len(stale))
	for _, record := range stale {
		ids = append(ids, record.Id)
	}
	if err := DB.Where("id IN ?", ids).Delete(&VoiceGeneration{}).Error; err != nil {
		return nil, err
	}
	return stale, nil
}
