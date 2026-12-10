package model

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// VoiceTeamCharUsage is the per-member character ledger for one package
// period. Reservations are atomic, so concurrent speech calls cannot overspend
// the member's share.
type VoiceTeamCharUsage struct {
	Id             int   `gorm:"primaryKey"`
	SubscriptionId int   `gorm:"not null;uniqueIndex"`
	TeamId         int   `gorm:"not null;index"`
	UserId         int   `gorm:"not null;index"`
	PeriodStart    int64 `gorm:"bigint;not null;default:0"`
	PeriodEnd      int64 `gorm:"bigint;not null;default:0"`
	CharsLimit     int   `gorm:"not null;default:0"`
	CharsUsed      int   `gorm:"not null;default:0"`
	CreatedAt      int64 `gorm:"bigint;not null;default:0"`
	UpdatedAt      int64 `gorm:"bigint;not null;default:0"`
}

func (VoiceTeamCharUsage) TableName() string {
	return "voice_team_char_usages"
}

var ErrVoiceTeamNotActive = errors.New("voice package is not active")

type VoiceTeamCharsExhaustedError struct {
	Used      int
	Limit     int
	PeriodEnd int64
}

func (e *VoiceTeamCharsExhaustedError) Error() string {
	until := ""
	if e.PeriodEnd > 0 {
		until = fmt.Sprintf(" until %s", time.Unix(e.PeriodEnd, 0).Format("2006-01-02"))
	}
	return fmt.Sprintf("voice package character allowance spent: %d/%d%s", e.Used, e.Limit, until)
}

type VoiceTeamCharReservation struct {
	SubscriptionId int
	Chars          int
}

// ReserveVoiceTeamChars claims characters before an upstream speech request.
// The caller releases the reservation when the request is definitively refused.
func ReserveVoiceTeamChars(userId, teamId, chars int) (*VoiceTeamCharReservation, error) {
	if userId <= 0 || teamId <= 0 || chars <= 0 {
		return nil, common.NewMessage("Invalid voice package character reservation")
	}
	now := common.GetTimestamp()
	var team VoiceTeam
	if err := DB.Where("id = ? AND status = ? AND end_time > ?", teamId, VoiceTeamStatusActive, now).First(&team).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrVoiceTeamNotActive
		}
		return nil, err
	}
	var member VoiceTeamMember
	if err := DB.Where("team_id = ? AND user_id = ? AND refunded_at = 0", team.Id, userId).First(&member).Error; err != nil {
		return nil, err
	}
	if member.UserSubscriptionId <= 0 {
		return nil, common.NewMessage("Voice package entitlement is not ready")
	}
	limit := member.CharsLimit
	if limit <= 0 {
		// Backfill packages created before the immutable snapshot existed.
		limit = team.CharsPerMember()
		if err := DB.Model(&VoiceTeamMember{}).
			Where("id = ? AND chars_limit <= 0", member.Id).
			Update("chars_limit", limit).Error; err != nil {
			return nil, err
		}
		member.CharsLimit = limit
	}
	if limit <= 0 {
		return nil, common.NewMessage("Voice package character allowance is not configured")
	}
	usage := VoiceTeamCharUsage{
		SubscriptionId: member.UserSubscriptionId,
		TeamId:         team.Id,
		UserId:         userId,
		PeriodStart:    team.StartTime,
		PeriodEnd:      team.EndTime,
		CharsLimit:     limit,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := DB.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "subscription_id"}}, DoNothing: true}).Create(&usage).Error; err != nil {
		return nil, err
	}
	if err := DB.Model(&VoiceTeamCharUsage{}).
		Where("subscription_id = ? AND period_end < ?", member.UserSubscriptionId, team.EndTime).
		Updates(map[string]any{
			"chars_used":   0,
			"chars_limit":  limit,
			"period_start": team.StartTime,
			"period_end":   team.EndTime,
			"updated_at":   now,
		}).Error; err != nil {
		return nil, err
	}
	// Recheck expiry and membership in the same statement that spends characters.
	// A package ending between the lookup above and this update spends nothing.
	activeMembership := DB.Model(&VoiceTeamMember{}).
		Select("1").
		Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
		Where("voice_team_members.user_subscription_id = voice_team_char_usages.subscription_id").
		Where("voice_team_members.user_id = ? AND voice_team_members.team_id = ? AND voice_team_members.refunded_at = 0", userId, teamId).
		Where("voice_teams.status = ? AND voice_teams.end_time > ?", VoiceTeamStatusActive, now)
	result := DB.Model(&VoiceTeamCharUsage{}).
		Where("subscription_id = ? AND chars_used + ? <= chars_limit", member.UserSubscriptionId, chars).
		Where("EXISTS (?)", activeMembership).
		Updates(map[string]any{
			"chars_used": gorm.Expr("chars_used + ?", chars),
			"updated_at": now,
		})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		var current VoiceTeamCharUsage
		if err := DB.Select("chars_used", "chars_limit", "period_end").Where("subscription_id = ?", member.UserSubscriptionId).First(&current).Error; err != nil {
			return nil, err
		}
		var active int64
		if err := DB.Model(&VoiceTeam{}).Where("id = ? AND status = ? AND end_time > ?", teamId, VoiceTeamStatusActive, common.GetTimestamp()).Count(&active).Error; err != nil {
			return nil, err
		}
		if active == 0 {
			return nil, ErrVoiceTeamNotActive
		}
		return nil, &VoiceTeamCharsExhaustedError{Used: current.CharsUsed, Limit: current.CharsLimit, PeriodEnd: current.PeriodEnd}
	}
	return &VoiceTeamCharReservation{SubscriptionId: member.UserSubscriptionId, Chars: chars}, nil
}

func releaseVoiceTeamChars(tx *gorm.DB, reservation *VoiceTeamCharReservation) error {
	if reservation == nil || reservation.SubscriptionId <= 0 || reservation.Chars <= 0 {
		return nil
	}
	return tx.Model(&VoiceTeamCharUsage{}).
		Where("subscription_id = ? AND chars_used >= ?", reservation.SubscriptionId, reservation.Chars).
		Updates(map[string]any{
			"chars_used": gorm.Expr("chars_used - ?", reservation.Chars),
			"updated_at": common.GetTimestamp(),
		}).Error
}

// ReleaseVoiceTeamChars releases a reservation outside the speech rejection
// path. Speech rejections use RejectVoicePackageSpeechRequest so the character
// release and request-state change commit together.
func ReleaseVoiceTeamChars(reservation *VoiceTeamCharReservation) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		return releaseVoiceTeamChars(tx, reservation)
	})
}

// RejectVoicePackageSpeechRequest releases a definitive upstream rejection and
// marks the request retryable in one transaction. If either write fails, the
// reservation stays spent and the request stays blocked instead of charging a
// retry twice.
func RejectVoicePackageSpeechRequest(reservation *VoiceTeamCharReservation, teamId, memberId int, requestId string) error {
	return DB.Transaction(func(tx *gorm.DB) error {
		var request VoicePackageSpeechRequest
		if err := lockForUpdate(tx).
			Where("team_id = ? AND member_id = ? AND request_id = ? AND status = ?", teamId, memberId, requestId, VoicePackageSpeechInProgress).
			First(&request).Error; err != nil {
			return err
		}
		if err := releaseVoiceTeamChars(tx, reservation); err != nil {
			return err
		}
		return tx.Model(&request).Updates(map[string]any{
			"status":     VoicePackageSpeechFailed,
			"updated_at": common.GetTimestamp(),
		}).Error
	})
}

func VoiceTeamCharsPerMember(size int) int {
	if size < 1 {
		return 0
	}
	return operation_setting.GetVoicePackageSetting().Chars / size
}

func VoiceTeamCharUsageForUser(userId int) (*VoiceTeamCharUsage, error) {
	team, err := ActiveVoiceTeamForUser(userId)
	if err != nil {
		return nil, err
	}
	if team == nil {
		return nil, nil
	}
	member, err := GetVoiceTeamMembership(team.Id, userId)
	if err != nil {
		return nil, err
	}
	if member == nil || member.UserSubscriptionId <= 0 {
		return nil, nil
	}
	limit := member.CharsLimit
	if limit <= 0 {
		limit = team.CharsPerMember()
	}
	var usage VoiceTeamCharUsage
	err = DB.Where("subscription_id = ?", member.UserSubscriptionId).First(&usage).Error
	if err == gorm.ErrRecordNotFound {
		return &VoiceTeamCharUsage{
			SubscriptionId: member.UserSubscriptionId,
			TeamId:         team.Id,
			UserId:         userId,
			PeriodStart:    team.StartTime,
			PeriodEnd:      team.EndTime,
			CharsLimit:     limit,
		}, nil
	}
	if err != nil {
		return nil, err
	}
	return &usage, nil
}

const (
	VoicePackageSpeechInProgress = "in_progress"
	VoicePackageSpeechSucceeded  = "succeeded"
	VoicePackageSpeechFailed     = "failed"
	VoicePackageSpeechUnknown    = "unknown"
)

// VoicePackageSpeechRequest makes client request IDs replay-safe. Unknown and
// completed requests are never submitted or charged a second time.
type VoicePackageSpeechRequest struct {
	Id          int    `gorm:"primaryKey"`
	TeamId      int    `gorm:"not null;uniqueIndex:idx_voice_package_speech_request,priority:1"`
	MemberId    int    `gorm:"not null;uniqueIndex:idx_voice_package_speech_request,priority:2"`
	RequestId   string `gorm:"type:varchar(128);not null;uniqueIndex:idx_voice_package_speech_request,priority:3"`
	RequestHash string `gorm:"type:varchar(64);not null"`
	Status      string `gorm:"type:varchar(16);not null;index"`
	Chars       int    `gorm:"not null"`
	CreatedAt   int64  `gorm:"bigint;not null;default:0"`
	UpdatedAt   int64  `gorm:"bigint;not null;default:0"`
}

func (VoicePackageSpeechRequest) TableName() string {
	return "voice_package_speech_requests"
}

var ErrVoicePackageRequestConflict = errors.New("voice package request ID was already used for different input")

type VoicePackageSpeechRequestStart struct {
	Started bool
	Status  string
}

// BeginVoicePackageSpeechRequest atomically claims a client request ID. A
// definitively failed request may be retried; all other replays are rejected.
func BeginVoicePackageSpeechRequest(userId, teamId, memberId int, requestId, requestHash string, chars int) (*VoicePackageSpeechRequestStart, error) {
	requestId = strings.TrimSpace(requestId)
	if userId <= 0 || teamId <= 0 || memberId <= 0 || chars <= 0 || requestId == "" || len(requestId) > 128 || strings.ContainsAny(requestId, "\r\n") || len(requestHash) != 64 {
		return nil, common.NewMessage("Invalid voice package request ID")
	}
	var team VoiceTeam
	if err := DB.First(&team, teamId).Error; err != nil {
		return nil, err
	}
	if team.PreviousTeamId > 0 {
		rootTeamId := team.RootTeamId
		if rootTeamId == 0 {
			rootTeamId = team.Id
		}
		var prior VoicePackageSpeechRequest
		err := DB.Model(&VoicePackageSpeechRequest{}).Select("voice_package_speech_requests.*").
			Joins("JOIN voice_teams ON voice_teams.id = voice_package_speech_requests.team_id").
			Joins("JOIN voice_team_members ON voice_team_members.id = voice_package_speech_requests.member_id").
			Where("voice_team_members.user_id = ? AND voice_package_speech_requests.request_id = ? AND voice_package_speech_requests.team_id <> ?", userId, requestId, team.Id).
			Where("voice_teams.id = ? OR voice_teams.root_team_id = ?", rootTeamId, rootTeamId).
			Order("voice_package_speech_requests.id DESC").First(&prior).Error
		if err == nil {
			if prior.RequestHash != requestHash {
				return nil, ErrVoicePackageRequestConflict
			}
			if prior.Status != VoicePackageSpeechFailed {
				return &VoicePackageSpeechRequestStart{Status: prior.Status}, nil
			}
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
	}
	now := common.GetTimestamp()
	request := VoicePackageSpeechRequest{
		TeamId: teamId, MemberId: memberId, RequestId: requestId,
		RequestHash: requestHash, Status: VoicePackageSpeechInProgress, Chars: chars,
		CreatedAt: now, UpdatedAt: now,
	}
	result := DB.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "team_id"}, {Name: "member_id"}, {Name: "request_id"}},
		DoNothing: true,
	}).Create(&request)
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected == 1 {
		return &VoicePackageSpeechRequestStart{Started: true, Status: VoicePackageSpeechInProgress}, nil
	}
	var existing VoicePackageSpeechRequest
	if err := DB.Where("team_id = ? AND member_id = ? AND request_id = ?", teamId, memberId, requestId).First(&existing).Error; err != nil {
		return nil, err
	}
	if existing.RequestHash != requestHash {
		return nil, ErrVoicePackageRequestConflict
	}
	if existing.Status == VoicePackageSpeechFailed {
		result := DB.Model(&VoicePackageSpeechRequest{}).
			Where("id = ? AND status = ?", existing.Id, VoicePackageSpeechFailed).
			Updates(map[string]any{"status": VoicePackageSpeechInProgress, "updated_at": common.GetTimestamp()})
		if result.Error != nil {
			return nil, result.Error
		}
		if result.RowsAffected == 1 {
			return &VoicePackageSpeechRequestStart{Started: true, Status: VoicePackageSpeechInProgress}, nil
		}
		if err := DB.First(&existing, existing.Id).Error; err != nil {
			return nil, err
		}
	}
	return &VoicePackageSpeechRequestStart{Status: existing.Status}, nil
}

// FinishVoicePackageSpeechRequest records the outcome for future retries.
func FinishVoicePackageSpeechRequest(teamId, memberId int, requestId, status string) error {
	if status != VoicePackageSpeechSucceeded && status != VoicePackageSpeechFailed && status != VoicePackageSpeechUnknown {
		return common.NewMessage("Invalid voice package request status")
	}
	return DB.Model(&VoicePackageSpeechRequest{}).
		Where("team_id = ? AND member_id = ? AND request_id = ? AND status = ?", teamId, memberId, requestId, VoicePackageSpeechInProgress).
		Updates(map[string]any{"status": status, "updated_at": common.GetTimestamp()}).Error
}
