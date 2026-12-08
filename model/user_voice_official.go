package model

import (
	"errors"
	"fmt"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"gorm.io/gorm"
)

// Official clones live on the shared official account, which caps how many
// voices exist at once and how many it creates or recreates per month. Every
// rule that rations those two numbers between site users is kept here so the
// controller and the relay cannot drift apart.
const (
	VoiceEngineOfficial = "official"

	VoiceStatusDone   = "done"
	VoiceStatusStowed = "stowed"

	// OfficialCloneGroup is the only token group whose channel reaches the
	// official account, so it is the only group that can synthesize these.
	OfficialCloneGroup = common.OfficialCloneGroup
	// ThirdPartyCloneGroup prices the clearance route and speaks the third-party
	// library, which mirrors the official premade voices plus the Chinese
	// presets. It is the only group that can use a standard-engine clone.
	ThirdPartyCloneGroup = "语音-第三方"

	// Users registered before OfficialCloneLegacyCutoff (2026-11-29 00:00
	// +08:00) keep the original two clones; later sign-ups get one. The
	// cutoff is the start of the day the one-clone rule was written, so an
	// account created hours earlier that day is not treated as legacy.
	OfficialCloneMaxPerUser             = 1
	OfficialCloneMaxPerLegacyUser       = 2
	OfficialCloneLegacyCutoff     int64 = 1795881600
	OfficialCloneMaxOps                 = 5
	OfficialCloneOpsWindow              = 30 * 24 * 60 * 60
	OfficialCloneIdleForStow            = 7 * 24 * 60 * 60
	officialCloneTouchSeconds           = 60 * 60

	VoiceCloneOpCreate  = "create"
	VoiceCloneOpRestore = "restore"
	// Design previews spend account credits without creating a voice, so they
	// are rationed per day instead of against the create/restore budget.
	VoiceCloneOpDesignPreview = "design_preview"
)

var (
	ErrOfficialCloneWrongGroup = errors.New("这是官方引擎克隆的音色，只能在 语音-官方 分组用：打开「API 密钥」页面，点这把 Key 右边的铅笔图标，把分组改成「语音-官方」保存，再试一次就行（Key 本身不用换）")
	ErrNoUsableOfficialClone   = errors.New("「语音-官方」分组里的 my-clone 指你自己的官方克隆，你还没有能用的：打开音色工坊（/voice-studio），克隆时选「官方」引擎；已经用标准引擎克隆过音色的，在那个音色上点一次「搬到官方」就能搬过来")
	// ErrOfficialCloneStowed matches every *OfficialCloneStowedError via
	// errors.Is, so callers can classify without caring who is asking.
	ErrOfficialCloneStowed = errors.New("official clone is stowed")
)

// OfficialCloneStowedError explains a stowed clone. The owner can restore it,
// anyone else can only pick another voice, so the two get different steps.
type OfficialCloneStowedError struct {
	VoiceName string
	Owner     bool
}

func (e *OfficialCloneStowedError) Error() string {
	if e.Owner {
		return fmt.Sprintf("你的官方克隆『%s』因为长时间没用被暂时收起了，录音还在。打开音色工坊（/voice-studio），在这个音色上点『启用』，大约 10 秒后就能用。", e.VoiceName)
	}
	return "这个公开音色被作者暂时收起了，请换一个音色"
}

func (e *OfficialCloneStowedError) Is(target error) bool {
	return target == ErrOfficialCloneStowed
}

// VoiceCloneOp records each create or restore on the official account. Both
// spend the account's monthly edit budget, so the per-user cap counts them
// together over a rolling window.
type VoiceCloneOp struct {
	Id        int    `json:"id" gorm:"primaryKey"`
	UserId    int    `json:"user_id" gorm:"index;not null"`
	VoiceId   string `json:"voice_id" gorm:"type:varchar(64)"`
	Kind      string `json:"kind" gorm:"type:varchar(16)"`
	CreatedAt int64  `json:"created_at"`
}

func (VoiceCloneOp) TableName() string {
	return "voice_clone_ops"
}

// GetUserVoiceBySpeechId finds a clone by its site id or, for official clones,
// by its current upstream id. The site id wins when both could match.
func GetUserVoiceBySpeechId(voiceId string) (*UserVoice, error) {
	record, err := GetUserVoiceByVoiceId(voiceId)
	if err != nil || record != nil || voiceId == "" {
		return record, err
	}
	var voice UserVoice
	err = DB.Where("upstream_voice_id = ? AND engine = ?", voiceId, VoiceEngineOfficial).First(&voice).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &voice, nil
}

// preferredOfficialCloneForAlias resolves my-clone inside the official group.
// When the user only has stowed clones the stowed message is more useful than
// "you have none", because one click on 启用 fixes it.
func preferredOfficialCloneForAlias(userId int) (*UserVoice, error) {
	var voice UserVoice
	err := DB.Where("user_id = ? AND engine = ? AND status = ?", userId, VoiceEngineOfficial, VoiceStatusDone).
		Order("created_at DESC, id DESC").
		First(&voice).Error
	if err == nil {
		return &voice, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	err = DB.Where("user_id = ? AND engine = ? AND status = ?", userId, VoiceEngineOfficial, VoiceStatusStowed).
		Order("created_at DESC, id DESC").
		First(&voice).Error
	if err == nil {
		return nil, &OfficialCloneStowedError{VoiceName: voice.VoiceName, Owner: true}
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	return nil, ErrNoUsableOfficialClone
}

// resolveOfficialCloneForSpeech runs after the visibility check and returns
// the upstream id to synthesize with.
func resolveOfficialCloneForSpeech(record *UserVoice, userId int, group string) (string, error) {
	if record.Status == VoiceStatusStowed {
		return "", &OfficialCloneStowedError{VoiceName: record.VoiceName, Owner: record.UserId == userId}
	}
	if record.Status != VoiceStatusDone {
		return "", ErrUserVoiceNotReady
	}
	if group != OfficialCloneGroup {
		return "", ErrOfficialCloneWrongGroup
	}
	touchOfficialCloneUsage(record, common.GetTimestamp())
	if record.UpstreamVoiceId != "" {
		return record.UpstreamVoiceId, nil
	}
	return record.VoiceId, nil
}

// touchOfficialCloneUsage keeps last_used_at fresh enough for the 7-day stow
// rule without writing on every synthesis request.
func touchOfficialCloneUsage(record *UserVoice, now int64) {
	if now-record.LastUsedAt < officialCloneTouchSeconds {
		return
	}
	err := DB.Model(&UserVoice{}).
		Where("id = ? AND last_used_at < ?", record.Id, now-officialCloneTouchSeconds).
		Update("last_used_at", now).Error
	if err != nil {
		common.SysError("failed to record official clone usage: " + err.Error())
		return
	}
	record.LastUsedAt = now
}

// OfficialCloneLimitForUser is how many official clones one user may own.
// Every gate and the studio quota read the limit through this function so a
// later entitlement (for example one slot per amount recharged) only has to
// change one place instead of every caller.
//
// A registration time that cannot be read counts as a new user, so a lookup
// failure never grants the larger legacy allowance.
//
// A member of a running voice package keeps the larger of the two: the
// package's share of clone slots, or the ordinary allowance.
func OfficialCloneLimitForUser(userId int) int {
	limit := OfficialCloneMaxPerUser
	var createdAt int64
	err := DB.Model(&User{}).Select("created_at").Where("id = ?", userId).Scan(&createdAt).Error
	if err == nil && createdAt > 0 && createdAt < OfficialCloneLegacyCutoff {
		limit = OfficialCloneMaxPerLegacyUser
	}
	if team, err := ActiveVoiceTeamForUser(userId); err == nil && team != nil {
		limit = max(limit, VoiceTeamSlots(team.Size))
	}
	return limit
}

// OfficialCloneMaxOpsForUser is the create/restore budget per window. A
// voice package raises it, since its members own many more slots to fill.
func OfficialCloneMaxOpsForUser(userId int) int64 {
	if team, err := ActiveVoiceTeamForUser(userId); err == nil && team != nil {
		return max(OfficialCloneMaxOps, int64(operation_setting.GetVoicePackageSetting().MaxOps))
	}
	return OfficialCloneMaxOps
}

// CountOfficialClones counts the user's official clones, stowed ones included:
// a stowed clone still owns a sample and can come back at any time.
func CountOfficialClones(userId int) (int64, error) {
	var count int64
	err := DB.Model(&UserVoice{}).Where("user_id = ? AND engine = ?", userId, VoiceEngineOfficial).Count(&count).Error
	return count, err
}

func CountVoiceCloneOpsSince(userId int, since int64) (int64, error) {
	var count int64
	err := DB.Model(&VoiceCloneOp{}).Where("user_id = ? AND created_at >= ?", userId, since).Count(&count).Error
	return count, err
}

// CountVoiceCloneOpsSinceKind counts one kind of operation, for budgets that
// must not share the create/restore window (design previews today).
func CountVoiceCloneOpsSinceKind(userId int, kind string, since int64) (int64, error) {
	var count int64
	err := DB.Model(&VoiceCloneOp{}).Where("user_id = ? AND kind = ? AND created_at >= ?", userId, kind, since).Count(&count).Error
	return count, err
}

// RecordVoiceCloneOp stores an operation that spent account credits without
// creating a voice row, so the daily budget cannot be bypassed by reloading.
func RecordVoiceCloneOp(userId int, voiceId, kind string, now int64) error {
	return DB.Create(&VoiceCloneOp{UserId: userId, VoiceId: voiceId, Kind: kind, CreatedAt: now}).Error
}

// officialCloneLastActive is the stow ordering key: the last synthesis, or the
// creation time for a clone that was never used.
const officialCloneLastActive = "COALESCE(NULLIF(last_used_at, 0), created_at)"

// PickStowableOfficialClones returns up to limit available official clones
// idle since before cutoff, the longest idle first. Design voices are left
// alone: they have no recording, so a stow would destroy them for good. Voices
// of a running voice package are paid for, so they are never stowed to make
// room for someone else.
func PickStowableOfficialClones(cutoff int64, limit int) ([]UserVoice, error) {
	var voices []UserVoice
	err := DB.Where(
		"engine = ? AND status = ? AND COALESCE(NULLIF(source, ''), ?) <> ? AND "+officialCloneLastActive+" < ?",
		VoiceEngineOfficial, VoiceStatusDone, VoiceSourceSample, VoiceSourceDesign, cutoff,
	).
		Where("user_id NOT IN (?)", activeVoiceTeamMembers(common.GetTimestamp())).
		Order(officialCloneLastActive + " ASC, id ASC").
		Limit(limit).
		Find(&voices).Error
	return voices, err
}

// PickOfficialClonesBeyond returns the user's available recorded clones past
// the keep most recently used ones. When a voice package ends, these are the
// voices the user no longer has room for; they are stowed, never deleted.
func PickOfficialClonesBeyond(userId int, keep int) ([]UserVoice, error) {
	var voices []UserVoice
	err := DB.Where(
		"user_id = ? AND engine = ? AND status = ? AND COALESCE(NULLIF(source, ''), ?) <> ?",
		userId, VoiceEngineOfficial, VoiceStatusDone, VoiceSourceSample, VoiceSourceDesign,
	).
		Order(officialCloneLastActive + " DESC, id DESC").
		Find(&voices).Error
	if err != nil || len(voices) <= keep {
		return nil, err
	}
	return voices[max(keep, 0):], nil
}

// RenameOfficialClone stores the new display name once the upstream accepted
// it. The voice id, the sample and the slot all stay the same.
func RenameOfficialClone(id int, name string) error {
	return DB.Model(&UserVoice{}).Where("id = ?", id).
		Update("voice_name", name).Error
}

// UpdateOfficialCloneLabels changes only the display labels of an official
// clone. They are metadata for the voice card and the picker filters; the TTS
// request never reads them, so no upstream call is involved.
func UpdateOfficialCloneLabels(id int, languageTag, gender, accent string) error {
	return DB.Model(&UserVoice{}).Where("id = ?", id).
		Updates(map[string]any{
			"language_tag": languageTag,
			"gender":       gender,
			"accent":       accent,
		}).Error
}

func MarkOfficialCloneStowed(id int, now int64) error {
	return DB.Model(&UserVoice{}).Where("id = ? AND status = ?", id, VoiceStatusDone).
		Updates(map[string]any{"status": VoiceStatusStowed, "stowed_at": now}).Error
}

// CreateOfficialClone stores a new clone together with the operation that
// spent the account budget, so the per-user cap never misses a create.
func CreateOfficialClone(voice *UserVoice, now int64) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(voice).Error; err != nil {
			return err
		}
		return tx.Create(&VoiceCloneOp{UserId: voice.UserId, VoiceId: voice.VoiceId, Kind: VoiceCloneOpCreate, CreatedAt: now}).Error
	})
}

// MarkOfficialCloneRestored makes a stowed clone usable under its new upstream
// id. The operation is charged to the owner even when an admin restores it.
func MarkOfficialCloneRestored(voice *UserVoice, upstreamVoiceId string, now int64) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		result := tx.Model(&UserVoice{}).Where("id = ? AND status = ?", voice.Id, VoiceStatusStowed).
			Updates(map[string]any{
				"status":            VoiceStatusDone,
				"upstream_voice_id": upstreamVoiceId,
				"last_used_at":      now,
				"stowed_at":         0,
			})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return errors.New("official clone is no longer stowed")
		}
		return tx.Create(&VoiceCloneOp{UserId: voice.UserId, VoiceId: voice.VoiceId, Kind: VoiceCloneOpRestore, CreatedAt: now}).Error
	})
}

// ListOfficialClonesVisibleTo returns the official clones a caller may see:
// their own, everyone's public ones, or all of them for an admin.
func ListOfficialClonesVisibleTo(userId int, isAdmin bool) ([]UserVoice, error) {
	var voices []UserVoice
	query := DB.Where("engine = ?", VoiceEngineOfficial)
	if !isAdmin {
		query = query.Where("user_id = ? OR visibility = ?", userId, VoiceVisibilityPublic)
	}
	err := query.Order("created_at DESC, id DESC").Find(&voices).Error
	return voices, err
}

// ListAllOfficialClones returns every official clone on the site, the longest
// idle first. The row count is bounded by users × the per-user limit, so the
// admin overview can aggregate in memory instead of running several queries.
func ListAllOfficialClones() ([]UserVoice, error) {
	var voices []UserVoice
	err := DB.Where("engine = ?", VoiceEngineOfficial).
		Order(officialCloneLastActive + " DESC, id DESC").
		Find(&voices).Error
	return voices, err
}

// FindOfficialPromotion returns the official clone already rebuilt from a
// standard clone, stowed or not. Clones promoted before PromotedFrom existed
// are recognised by owner and the name 搬到官方 gave them.
func FindOfficialPromotion(userId int, sourceVoiceId string, promotedName string) (*UserVoice, error) {
	var voice UserVoice
	order := "CASE WHEN status = '" + VoiceStatusDone + "' THEN 0 ELSE 1 END, created_at DESC, id DESC"
	err := DB.Where("user_id = ? AND engine = ? AND promoted_from = ?", userId, VoiceEngineOfficial, sourceVoiceId).
		Order(order).First(&voice).Error
	if err == nil {
		return &voice, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	if promotedName == "" {
		return nil, nil
	}
	err = DB.Where("user_id = ? AND engine = ? AND (promoted_from IS NULL OR promoted_from = '') AND lower(voice_name) = lower(?)",
		userId, VoiceEngineOfficial, promotedName).
		Order(order).First(&voice).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &voice, nil
}
