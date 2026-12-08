package model

import (
	"errors"
	"fmt"
	"strings"

	"github.com/QuantumNous/new-api/common"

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

	// OfficialCloneGroup is the shared official speech route.
	OfficialCloneGroup = "语音-官方"
	// ElevenLabsCloneGroup is the private, account-gated ElevenLabs route used
	// by the voice workbench and group-buy entitlements.
	ElevenLabsCloneGroup = "11labs"
	// ThirdPartyCloneGroup is retained for stored keys and historical rows. It
	// is no longer selectable; requests that still name it use the official route.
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

// NormalizeVoiceGroup keeps retired third-party keys and saved UI state on the
// official route. The third-party group is no longer user-selectable.
func NormalizeVoiceGroup(group string) string {
	if group == ThirdPartyCloneGroup {
		return OfficialCloneGroup
	}
	return group
}

// IsOfficialVoiceGroup reports whether a group reaches an official ElevenLabs
// account rather than the standard/Fish speech route.
func IsOfficialVoiceGroup(group string) bool {
	return group == OfficialCloneGroup || group == ElevenLabsCloneGroup
}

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
	Group     string `json:"group" gorm:"type:varchar(32);not null;default:'';index"`
	VoiceId   string `json:"voice_id" gorm:"type:varchar(64)"`
	Kind      string `json:"kind" gorm:"type:varchar(16)"`
	CreatedAt int64  `json:"created_at"`
}

func (VoiceCloneOp) TableName() string {
	return "voice_clone_ops"
}

// ResolveVoicePackageVoice resolves only the member's own finished official
// clone. A package key is not a general relay token and must never read another
// member's private voice or a third-party clone.
func ResolveVoicePackageVoice(userId int, voiceId string) (string, error) {
	var record *UserVoice
	var err error
	if strings.EqualFold(strings.TrimSpace(voiceId), "my-clone") {
		record, err = preferredOfficialCloneForAlias(userId, ElevenLabsCloneGroup)
	} else {
		record, err = GetUserVoiceBySpeechId(strings.TrimSpace(voiceId))
		if err == nil && record != nil && strings.EqualFold(record.VoiceName, strings.TrimSpace(voiceId)) {
			record, err = GetUserVoiceByNameForGroup(userId, voiceId, ElevenLabsCloneGroup)
		}
	}
	if err != nil {
		return "", err
	}
	if record == nil || record.UserId != userId || record.Group != ElevenLabsCloneGroup || record.Engine != VoiceEngineOfficial || record.Status != VoiceStatusDone {
		return "", common.NewMessage("Voice not found in this voice package")
	}
	upstream := record.UpstreamVoiceId
	if upstream == "" {
		upstream = record.VoiceId
	}
	return upstream, nil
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
func preferredOfficialCloneForAlias(userId int, group string) (*UserVoice, error) {
	var voice UserVoice
	query := DB.Where("user_id = ? AND engine = ? AND status = ?", userId, VoiceEngineOfficial, VoiceStatusDone)
	if group == ElevenLabsCloneGroup {
		query = query.Where("voice_group = ?", ElevenLabsCloneGroup)
	} else {
		query = query.Where("voice_group IN ?", []string{"", OfficialCloneGroup})
	}
	err := query.Order("created_at DESC, id DESC").First(&voice).Error
	if err == nil {
		return &voice, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, err
	}
	if group == ElevenLabsCloneGroup {
		err = DB.Where("user_id = ? AND engine = ? AND status = ? AND voice_group = ?", userId, VoiceEngineOfficial, VoiceStatusStowed, ElevenLabsCloneGroup).
			Order("created_at DESC, id DESC").First(&voice).Error
	} else {
		err = DB.Where("user_id = ? AND engine = ? AND status = ? AND voice_group IN ?", userId, VoiceEngineOfficial, VoiceStatusStowed, []string{"", OfficialCloneGroup}).
			Order("created_at DESC, id DESC").First(&voice).Error
	}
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
	if !IsOfficialVoiceGroup(group) {
		return "", ErrOfficialCloneWrongGroup
	}
	if group == ElevenLabsCloneGroup && record.Group != ElevenLabsCloneGroup {
		return "", ErrOfficialCloneWrongGroup
	}
	if group == OfficialCloneGroup && record.Group == ElevenLabsCloneGroup {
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

// OfficialCloneLimitForUser is the ordinary route's clone allowance.
func OfficialCloneLimitForUser(userId int) int {
	limit := OfficialCloneMaxPerUser
	var createdAt int64
	err := DB.Model(&User{}).Select("created_at").Where("id = ?", userId).Scan(&createdAt).Error
	if err == nil && createdAt > 0 && createdAt < OfficialCloneLegacyCutoff {
		limit = OfficialCloneMaxPerLegacyUser
	}
	return limit
}

// VoicePackageCloneLimitForUser is the frozen private-route allowance.
func VoicePackageCloneLimitForUser(userId int) int {
	if team, err := ActiveVoiceTeamForUser(userId); err == nil && team != nil {
		return team.CloneSlotsPerMember()
	}
	return OfficialCloneLimitForUser(userId)
}

// OfficialCloneMaxOpsForUser is the ordinary route's rolling create/restore
// budget. Package membership does not change it.
func OfficialCloneMaxOpsForUser(userId int) int64 {
	return OfficialCloneMaxOps
}

// VoicePackageMaxOpsForUser is the frozen private-route operation budget.
func VoicePackageMaxOpsForUser(userId int) int64 {
	if team, err := ActiveVoiceTeamForUser(userId); err == nil && team != nil {
		return team.MaxOpsPerMember()
	}
	return OfficialCloneMaxOps
}

// OfficialCloneOpsWindowStartForUser keeps the ordinary rolling window.
func OfficialCloneOpsWindowStartForUser(userId int, now int64) int64 {
	return now - OfficialCloneOpsWindow
}

// VoicePackageOpsWindowStartForUser starts a package member's create/restore
// budget when their package starts; ordinary users keep the rolling window.
func VoicePackageOpsWindowStartForUser(userId int, now int64) int64 {
	start := now - OfficialCloneOpsWindow
	if team, err := ActiveVoiceTeamForUser(userId); err == nil && team != nil {
		start = max(start, team.StartTime)
	}
	return start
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

// CountOfficialClones counts the user's official clones, stowed ones included:
// a stowed clone still owns a sample and can come back at any time.
func CountOfficialClones(userId int) (int64, error) {
	var count int64
	err := DB.Model(&UserVoice{}).Where("user_id = ? AND engine = ?", userId, VoiceEngineOfficial).Count(&count).Error
	return count, err
}

// CountVoiceCloneOpsSince counts operations on one route. Legacy empty-group
// rows belong to the ordinary route; package operations never spend its budget.
func CountVoiceCloneOpsSince(userId int, group string, since int64) (int64, error) {
	var count int64
	query := DB.Model(&VoiceCloneOp{}).Where("user_id = ? AND created_at >= ?", userId, since)
	if group == ElevenLabsCloneGroup {
		query = query.Where(commonGroupCol+" = ?", ElevenLabsCloneGroup)
	} else {
		query = query.Where(commonGroupCol+" IN ?", []string{"", OfficialCloneGroup})
	}
	err := query.Count(&count).Error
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
func RecordVoiceCloneOp(userId int, voiceId, kind, group string, now int64) error {
	return DB.Create(&VoiceCloneOp{UserId: userId, Group: group, VoiceId: voiceId, Kind: kind, CreatedAt: now}).Error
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

// PickOfficialClonesBeyond returns the user's ordinary official clones past
// the keep most recently used ones. Legacy empty-group rows belong to this
// route as well.
func PickOfficialClonesBeyond(userId int, keep int) ([]UserVoice, error) {
	return PickOfficialClonesBeyondForGroup(userId, OfficialCloneGroup, keep)
}

// PickOfficialClonesBeyondForGroup keeps group cleanup on the adapter that
// owns those voices; private package clones must never be sent to a Fish route.
func PickOfficialClonesBeyondForGroup(userId int, group string, keep int) ([]UserVoice, error) {
	var voices []UserVoice
	query := DB.Where(
		"user_id = ? AND engine = ? AND status = ? AND COALESCE(NULLIF(source, ''), ?) <> ?",
		userId, VoiceEngineOfficial, VoiceStatusDone, VoiceSourceSample, VoiceSourceDesign,
	)
	if group == ElevenLabsCloneGroup {
		query = query.Where("voice_group = ?", ElevenLabsCloneGroup)
	} else {
		query = query.Where("voice_group IN ?", []string{"", OfficialCloneGroup})
	}
	err := query.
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
		return tx.Create(&VoiceCloneOp{UserId: voice.UserId, Group: voice.Group, VoiceId: voice.VoiceId, Kind: VoiceCloneOpCreate, CreatedAt: now}).Error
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
		return tx.Create(&VoiceCloneOp{UserId: voice.UserId, Group: voice.Group, VoiceId: voice.VoiceId, Kind: VoiceCloneOpRestore, CreatedAt: now}).Error
	})
}

// ListOfficialClonesVisibleTo returns the official clones a caller may see:
// their own, everyone's public ones, or all of them for an admin.
func ListOfficialClonesVisibleTo(userId int, isAdmin bool, group string) ([]UserVoice, error) {
	var voices []UserVoice
	query := DB.Where("engine = ?", VoiceEngineOfficial)
	if group == ElevenLabsCloneGroup {
		query = query.Where("voice_group = ?", ElevenLabsCloneGroup)
	} else if group == OfficialCloneGroup {
		query = query.Where("voice_group IN ?", []string{"", OfficialCloneGroup})
	}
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
