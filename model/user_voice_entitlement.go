package model

import (
	"errors"
	"time"

	"gorm.io/gorm"
)

// UserVoiceEntitlement grants one site account access to the private 11labs
// route. Usage quota lives on the linked New API token so speech keeps the
// normal pre-consume/settlement path; clone slots are enforced separately by
// the official-clone reservation flow.
type UserVoiceEntitlement struct {
	Id             int   `json:"id" gorm:"primaryKey"`
	UserId         int   `json:"user_id" gorm:"not null;uniqueIndex"`
	TokenId        int   `json:"token_id" gorm:"not null;uniqueIndex"`
	QuotaLimit     int   `json:"quota_limit" gorm:"not null;default:0"`
	CloneSlotLimit int   `json:"clone_slot_limit" gorm:"not null;default:0"`
	ExpiresAt      int64 `json:"expires_at" gorm:"bigint;index;not null;default:0"`
	Enabled        bool  `json:"enabled" gorm:"not null;default:true"`
	CreatedAt      int64 `json:"created_at" gorm:"bigint;autoCreateTime"`
	UpdatedAt      int64 `json:"updated_at" gorm:"bigint;autoUpdateTime"`
}

func (UserVoiceEntitlement) TableName() string {
	return "user_voice_entitlements"
}

func GetVoiceEntitlementByUser(userId int) (*UserVoiceEntitlement, error) {
	if userId <= 0 {
		return nil, nil
	}
	var entitlement UserVoiceEntitlement
	err := DB.Where("user_id = ?", userId).First(&entitlement).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &entitlement, nil
}

func GetActiveVoiceEntitlement(userId int) (*UserVoiceEntitlement, error) {
	entitlement, err := GetVoiceEntitlementByUser(userId)
	if err != nil || entitlement == nil {
		return nil, err
	}
	now := time.Now().Unix()
	if !entitlement.Enabled || (entitlement.ExpiresAt > 0 && entitlement.ExpiresAt <= now) {
		return nil, nil
	}
	return entitlement, nil
}

func GetVoiceEntitlementByTokenId(tokenId int) (*UserVoiceEntitlement, error) {
	if tokenId <= 0 {
		return nil, nil
	}
	var entitlement UserVoiceEntitlement
	err := DB.Where("token_id = ?", tokenId).First(&entitlement).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &entitlement, nil
}

// CountOfficialClonesForGroup counts only clones stored on the requested
// official route. Legacy rows with an empty group belong to 语音-官方.
func CountOfficialClonesForGroup(userId int, group string) (int64, error) {
	if userId <= 0 {
		return 0, nil
	}
	query := DB.Model(&UserVoice{}).
		Where("user_id = ? AND engine = ?", userId, VoiceEngineOfficial)
	switch group {
	case ElevenLabsCloneGroup:
		query = query.Where("voice_group = ?", ElevenLabsCloneGroup)
	case OfficialCloneGroup:
		query = query.Where("voice_group IN ?", []string{"", OfficialCloneGroup})
	default:
		return 0, nil
	}
	var count int64
	err := query.Count(&count).Error
	return count, err
}
