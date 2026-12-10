package model

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

const (
	VoicePackageKeyPrefix   = "vpk_"
	VoicePackageKeysPerUser = 5
)

// VoicePackageKey is a workbench-only credential. It is deliberately separate
// from Token: package keys cannot select relay channels, groups, or models.
type VoicePackageKey struct {
	Id         int    `json:"id" gorm:"primaryKey"`
	TeamId     int    `json:"team_id" gorm:"not null;index"`
	MemberId   int    `json:"member_id" gorm:"not null;index"`
	UserId     int    `json:"user_id" gorm:"not null;index"`
	Name       string `json:"name" gorm:"type:varchar(64);not null;default:''"`
	KeyHash    string `json:"-" gorm:"type:varchar(64);uniqueIndex;not null"`
	KeyPrefix  string `json:"key_prefix" gorm:"type:varchar(16);not null"`
	CreatedAt  int64  `json:"created_at" gorm:"bigint;not null;default:0"`
	LastUsedAt int64  `json:"last_used_at" gorm:"bigint;not null;default:0"`
	RevokedAt  int64  `json:"revoked_at" gorm:"bigint;not null;default:0;index"`
}

func (VoicePackageKey) TableName() string {
	return "voice_package_keys"
}

func (k *VoicePackageKey) BeforeCreate(tx *gorm.DB) error {
	k.CreatedAt = common.GetTimestamp()
	return nil
}

func HashVoicePackageKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// CreateVoicePackageKey returns the plaintext secret once. Only its hash is
// stored, so a database read cannot recover a working package key.
func CreateVoicePackageKey(userId int, name string) (*VoicePackageKey, string, error) {
	name = strings.TrimSpace(name)
	if len(name) > 64 {
		return nil, "", common.NewMessage("Key name is too long")
	}
	if name == "" {
		name = "Voice package"
	}
	team, err := ActiveVoiceTeamForUser(userId)
	if err != nil {
		return nil, "", err
	}
	if team == nil {
		return nil, "", common.NewMessage("An active voice package is required")
	}
	member, err := GetVoiceTeamMembership(team.Id, userId)
	if err != nil {
		return nil, "", err
	}
	if member == nil || member.RefundedAt != 0 {
		return nil, "", common.NewMessage("An active voice package membership is required")
	}
	key := &VoicePackageKey{}
	plaintext := ""
	err = DB.Transaction(func(tx *gorm.DB) error {
		// The team row serializes issuance for every member on MySQL/PostgreSQL.
		// SQLite serializes the write itself; a busy writer fails closed.
		var current VoiceTeam
		if err := lockForUpdate(tx).Where("id = ?", team.Id).First(&current).Error; err != nil {
			return err
		}
		if current.Status != VoiceTeamStatusActive || current.EndTime <= common.GetTimestamp() {
			return common.NewMessage("An active voice package is required")
		}
		var currentMember VoiceTeamMember
		if err := tx.Where("team_id = ? AND user_id = ? AND refunded_at = 0", current.Id, userId).First(&currentMember).Error; err != nil {
			return err
		}
		var live int64
		if err := tx.Model(&VoicePackageKey{}).
			Where("user_id = ? AND team_id = ? AND revoked_at = 0", userId, current.Id).
			Count(&live).Error; err != nil {
			return err
		}
		if live >= VoicePackageKeysPerUser {
			return common.NewMessage("You can keep at most five voice package keys")
		}
		random, err := common.GenerateRandomCharsKey(48)
		if err != nil {
			return err
		}
		plaintext = VoicePackageKeyPrefix + random
		*key = VoicePackageKey{
			TeamId: current.Id, MemberId: currentMember.Id, UserId: userId,
			Name: name, KeyHash: HashVoicePackageKey(plaintext), KeyPrefix: plaintext[:12],
		}
		return tx.Create(key).Error
	})
	if err != nil {
		return nil, "", err
	}
	return key, plaintext, nil
}

func ListVoicePackageKeys(userId int) ([]VoicePackageKey, error) {
	keys := make([]VoicePackageKey, 0)
	err := DB.Select("voice_package_keys.id", "voice_package_keys.team_id", "voice_package_keys.member_id", "voice_package_keys.user_id",
		"voice_package_keys.name", "voice_package_keys.key_prefix", "voice_package_keys.created_at", "voice_package_keys.last_used_at", "voice_package_keys.revoked_at").
		Joins("JOIN voice_teams ON voice_teams.id = voice_package_keys.team_id").
		Joins("JOIN voice_team_members ON voice_team_members.team_id = voice_package_keys.team_id AND voice_team_members.user_id = voice_package_keys.user_id").
		Where("voice_package_keys.user_id = ? AND voice_package_keys.revoked_at = 0", userId).
		Where("voice_teams.status = ? AND voice_teams.end_time > ? AND voice_team_members.refunded_at = 0", VoiceTeamStatusActive, common.GetTimestamp()).
		Order("voice_package_keys.id DESC").Find(&keys).Error
	return keys, err
}

func RevokeVoicePackageKey(userId int, keyId int) error {
	if userId <= 0 || keyId <= 0 {
		return gorm.ErrRecordNotFound
	}
	result := DB.Model(&VoicePackageKey{}).
		Where("id = ? AND user_id = ? AND revoked_at = 0", keyId, userId).
		Update("revoked_at", common.GetTimestamp())
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// AuthenticateVoicePackageKey resolves a package credential and rechecks the
// live membership on every call. Revocation and package expiry therefore take
// effect without waiting for a cached key or token to expire.
func AuthenticateVoicePackageKey(plaintext string) (*VoicePackageKey, *VoiceTeam, *VoiceTeamMember, error) {
	if !strings.HasPrefix(plaintext, VoicePackageKeyPrefix) {
		return nil, nil, nil, errors.New("invalid voice package key")
	}
	var key VoicePackageKey
	err := DB.Where("key_hash = ? AND revoked_at = 0", HashVoicePackageKey(plaintext)).First(&key).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil, nil, errors.New("invalid voice package key")
	}
	if err != nil {
		return nil, nil, nil, err
	}
	if err := AdvanceVoiceTeamRenewalForUser(key.UserId); err != nil {
		return nil, nil, nil, err
	}
	// Renewal atomically moves live keys to the next paid membership.
	if err := DB.Where("id = ? AND revoked_at = 0", key.Id).First(&key).Error; err != nil {
		return nil, nil, nil, err
	}
	var owner User
	if err := DB.Select("id").Where("id = ? AND status = ?", key.UserId, common.UserStatusEnabled).First(&owner).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil, nil, errors.New("voice package user is not active")
		}
		return nil, nil, nil, err
	}
	var team VoiceTeam
	err = DB.Where("id = ? AND status = ? AND end_time > ?", key.TeamId, VoiceTeamStatusActive, common.GetTimestamp()).First(&team).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil, nil, errors.New("voice package is not active")
	}
	if err != nil {
		return nil, nil, nil, err
	}
	var member VoiceTeamMember
	err = DB.Where("id = ? AND team_id = ? AND user_id = ? AND refunded_at = 0", key.MemberId, team.Id, key.UserId).First(&member).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil, nil, errors.New("voice package membership is not active")
	}
	if err != nil {
		return nil, nil, nil, err
	}
	now := common.GetTimestamp()
	if key.LastUsedAt < now {
		_ = DB.Model(&VoicePackageKey{}).Where("id = ?", key.Id).Update("last_used_at", now).Error
		key.LastUsedAt = now
	}
	return &key, &team, &member, nil
}
