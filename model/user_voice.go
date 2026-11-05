package model

import (
	"errors"
	"strings"

	"gorm.io/gorm"
)

// Cloned voices are either public (the whole site may use them, the original
// behaviour) or private (only the owner may see and synthesize with them).
const (
	VoiceVisibilityPublic  = "public"
	VoiceVisibilityPrivate = "private"
)

var (
	ErrNoUsableUserClone  = errors.New("还没有可用的克隆音色，请先在语音工坊克隆一个")
	ErrUserVoiceForbidden = errors.New("该音色不可由当前账号使用，请选择自己的音色")
	ErrUserVoiceNotReady  = errors.New("音色尚未完成处理，请等待完成后再使用")
)

// UserVoice records who cloned a voice. The upstream voice library is shared by
// the whole relay (one Vibi account), so ownership decides who may retry or
// delete a cloned voice; visibility decides whether other users may use it at
// all. Rows created before the Visibility column existed default to public.
type UserVoice struct {
	Id          int    `json:"id" gorm:"primaryKey"`
	UserId      int    `json:"user_id" gorm:"index;not null"`
	VoiceId     string `json:"voice_id" gorm:"type:varchar(64);uniqueIndex;not null"`
	VoiceName   string `json:"voice_name" gorm:"type:varchar(128)"`
	LanguageTag string `json:"language_tag" gorm:"type:varchar(64)"`
	Gender      string `json:"gender" gorm:"type:varchar(16)"`
	Status      string `json:"status" gorm:"type:varchar(32)"`
	Visibility  string `json:"visibility" gorm:"type:varchar(16);not null;default:public"`
	CreatedAt   int64  `json:"created_at" gorm:"autoCreateTime"`
}

// NormalizeVoiceVisibility maps arbitrary client input onto a stored value.
// Anything unrecognised stays public, which is also the pre-existing behaviour.
func NormalizeVoiceVisibility(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), VoiceVisibilityPrivate) {
		return VoiceVisibilityPrivate
	}
	return VoiceVisibilityPublic
}

// NormalizeNewVoiceVisibility applies the clone-time default: a new voice is
// private unless the caller explicitly asked for public.
func NormalizeNewVoiceVisibility(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), VoiceVisibilityPublic) {
		return VoiceVisibilityPublic
	}
	return VoiceVisibilityPrivate
}

// VoiceVisibleTo reports whether the caller may see and use a cloned voice.
// Voices without an ownership record (presets or clones made outside the site)
// stay visible to everyone; private clones are limited to their owner and admins.
func VoiceVisibleTo(userId int, voiceId string, isAdmin bool) (bool, error) {
	record, err := GetUserVoiceByVoiceId(voiceId)
	if err != nil {
		return false, err
	}
	if record == nil {
		return true, nil
	}
	if NormalizeVoiceVisibility(record.Visibility) != VoiceVisibilityPrivate {
		return true, nil
	}
	return isAdmin || record.UserId == userId, nil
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

// GetPreferredUserVoice returns the user's newest finished clone, which is what
// the "my-clone" voice alias resolves to. Voices still processing are skipped
// so an older working clone keeps serving until the new one is ready.
func GetPreferredUserVoice(userId int) (*UserVoice, error) {
	var voice UserVoice
	err := DB.Where("user_id = ? AND status = ?", userId, "done").
		Order("created_at DESC, id DESC").
		First(&voice).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &voice, nil
}

// ResolveUserVoiceForSpeech applies the same alias and ownership rules to
// synchronous audio and owned asynchronous speech jobs. It returns a bare ID;
// transport-specific tuning must not participate in the ownership lookup.
func ResolveUserVoiceForSpeech(userId int, voiceId string, isAdmin bool) (string, error) {
	if DB == nil {
		return "", errors.New("voice ownership storage is unavailable")
	}
	voiceId, _, _ = strings.Cut(strings.TrimSpace(voiceId), "~s~")
	var record *UserVoice
	var err error
	if strings.EqualFold(voiceId, "my-clone") {
		record, err = GetPreferredUserVoice(userId)
		if err == nil && record == nil {
			return "", ErrNoUsableUserClone
		}
	} else if voiceId != "" {
		record, err = GetUserVoiceByVoiceId(voiceId)
	}
	if err != nil {
		return "", err
	}
	if record == nil {
		return voiceId, nil
	}
	if NormalizeVoiceVisibility(record.Visibility) == VoiceVisibilityPrivate && !isAdmin && record.UserId != userId {
		return "", ErrUserVoiceForbidden
	}
	if record.Status != "" && record.Status != "done" {
		return "", ErrUserVoiceNotReady
	}
	return record.VoiceId, nil
}

func UpdateUserVoiceStatus(voiceId string, status string) error {
	return DB.Model(&UserVoice{}).Where("voice_id = ?", voiceId).Update("status", status).Error
}

func UpdateUserVoiceVisibility(voiceId string, visibility string) error {
	return DB.Model(&UserVoice{}).Where("voice_id = ?", voiceId).
		Update("visibility", NormalizeVoiceVisibility(visibility)).Error
}

func DeleteUserVoiceRecord(voiceId string) error {
	return DB.Where("voice_id = ?", voiceId).Delete(&UserVoice{}).Error
}
