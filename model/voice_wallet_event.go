package model

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"reflect"
	"time"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	VoiceWalletEventPending    = "pending"
	VoiceWalletEventProcessing = "processing"
	VoiceWalletEventComplete   = "complete"
	VoiceWalletEventBlocked    = "blocked"
	voiceWalletLeaseSeconds    = 120
	voiceWalletMaxAttempts     = 12
)

var (
	ErrVoiceWalletBatchMode = common.NewMessage("Voice package wallet operations require batch updates to be disabled")
	ErrVoiceWalletLeaseLost = errors.New("voice wallet event lease lost")
)

// VoiceWalletEvent is committed with the wallet movement. Recovery only
// projects cache invalidation and the audit log; it must never move money.
// Batch mode is deliberately excluded: its unflushed reservations live in
// cache, so invalidating that cache would restore already reserved funds.
type VoiceWalletEvent struct {
	ID             int64  `gorm:"primaryKey"`
	EventKey       string `gorm:"type:varchar(96);not null;uniqueIndex"`
	Kind           string `gorm:"type:varchar(16);not null"`
	UserID         int    `gorm:"not null;index"`
	TeamID         int    `gorm:"not null;index"`
	MemberID       int    `gorm:"not null"`
	Delta          int64  `gorm:"type:bigint;not null"`
	TeamSize       int    `gorm:"not null"`
	Username       string `gorm:"type:varchar(255);not null"`
	Status         string `gorm:"type:varchar(16);not null;index:idx_voice_wallet_ready,priority:1"`
	Attempts       int    `gorm:"not null;default:0"`
	AvailableAt    int64  `gorm:"type:bigint;not null;default:0;index:idx_voice_wallet_ready,priority:2"`
	LeaseToken     string `gorm:"type:varchar(64);not null;default:''"`
	LeaseUntil     int64  `gorm:"type:bigint;not null;default:0;index"`
	CacheAppliedAt int64  `gorm:"type:bigint;not null;default:0"`
	LogAppliedAt   int64  `gorm:"type:bigint;not null;default:0"`
	CreatedAt      int64  `gorm:"type:bigint;not null"`
	UpdatedAt      int64  `gorm:"type:bigint;not null"`
	LastError      string `gorm:"type:text"`
}

func enqueueVoiceWalletEventTx(tx *gorm.DB, team *VoiceTeam, member *VoiceTeamMember, kind string, delta int64) error {
	if common.BatchUpdateEnabled {
		return ErrVoiceWalletBatchMode
	}
	if delta == 0 {
		return nil
	}
	if tx == nil || team == nil || member == nil || member.Id <= 0 || member.UserId <= 0 || member.TeamId != team.Id ||
		delta < -int64(common.MaxWalletQuota) || delta > int64(common.MaxWalletQuota) {
		return errors.New("invalid voice wallet event")
	}
	if (kind != "debit" && kind != "upgrade" && kind != "refund") || (kind == "refund") != (delta > 0) {
		return errors.New("invalid voice wallet event kind or direction")
	}
	var user User
	if err := tx.Select("username").First(&user, member.UserId).Error; err != nil {
		return err
	}
	now := common.GetTimestamp()
	event := VoiceWalletEvent{
		EventKey: fmt.Sprintf("vt:%d:%s", member.Id, kind), Kind: kind,
		UserID: member.UserId, TeamID: team.Id, MemberID: member.Id, Delta: delta,
		TeamSize: team.Size, Username: user.Username, Status: VoiceWalletEventPending,
		CreatedAt: now, UpdatedAt: now,
	}
	result := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "event_key"}}, DoNothing: true}).Create(&event)
	if result.Error != nil {
		return result.Error
	}
	var existing VoiceWalletEvent
	if err := tx.Where("event_key = ?", event.EventKey).First(&existing).Error; err != nil {
		return err
	}
	if existing.UserID != event.UserID || existing.TeamID != event.TeamID || existing.MemberID != event.MemberID ||
		existing.Kind != event.Kind || existing.Delta != event.Delta || existing.TeamSize != event.TeamSize {
		return fmt.Errorf("voice wallet event identity conflict: %s", event.EventKey)
	}
	return nil
}

func claimVoiceWalletEvent(ctx context.Context, id int64) (*VoiceWalletEvent, error) {
	token, err := common.GenerateRandomCharsKey(32)
	if err != nil {
		return nil, err
	}
	now := common.GetTimestamp()
	result := DB.WithContext(ctx).Model(&VoiceWalletEvent{}).
		Where("id = ? AND available_at <= ? AND (status = ? OR (status = ? AND lease_until <= ?))",
			id, now, VoiceWalletEventPending, VoiceWalletEventProcessing, now).
		Updates(map[string]any{"status": VoiceWalletEventProcessing, "lease_token": token, "lease_until": now + voiceWalletLeaseSeconds, "updated_at": now})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected != 1 {
		return nil, nil
	}
	var event VoiceWalletEvent
	if err := DB.WithContext(ctx).Where("id = ? AND lease_token = ?", id, token).First(&event).Error; err != nil {
		return nil, err
	}
	return &event, nil
}

func updateVoiceWalletClaim(ctx context.Context, event *VoiceWalletEvent, updates map[string]any) error {
	now := common.GetTimestamp()
	updates["updated_at"] = now
	result := DB.WithContext(ctx).Model(&VoiceWalletEvent{}).
		Where("id = ? AND status = ? AND lease_token = ? AND lease_until > ?", event.ID, VoiceWalletEventProcessing, event.LeaseToken, now).
		Updates(updates)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrVoiceWalletLeaseLost
	}
	return nil
}

func recordVoiceWalletLog(ctx context.Context, event *VoiceWalletEvent) error {
	if LOG_DB == nil {
		return errors.New("voice wallet log database is unavailable")
	}
	quota := event.Delta
	logType := LogTypeRefund
	var content *common.Message
	if quota > 0 {
		content = common.NewMessage("Voice package team refunded to wallet, quota returned: {{quota}}", map[string]any{"quota": quota})
	} else {
		quota = -quota
		logType = LogTypeTopup
		content = common.NewMessage("Voice package paid with balance, team of {{size}}, quota deducted: {{quota}}", map[string]any{"size": event.TeamSize, "quota": quota})
	}
	other := NewLogOther()
	log := Log{
		UserId: event.UserID, Username: event.Username, CreatedAt: event.CreatedAt,
		Type: logType, Content: other.setContent([]*common.Message{content}),
		Other: other.JSONString(), WalletEventID: &event.EventKey, RequestId: event.EventKey,
	}
	query := LOG_DB.WithContext(ctx)
	if common.UsingLogDatabase(common.DatabaseTypeClickHouse) {
		// MergeTree has no unique constraint. The lookup avoids ordinary retries,
		// but a crash/lease handover can still duplicate a ClickHouse row.
		var count int64
		if err := query.Model(&Log{}).Where("wallet_event_id = ?", event.EventKey).Count(&count).Error; err != nil {
			return err
		}
		if count == 0 {
			return query.Create(&log).Error
		}
	} else {
		result := query.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "wallet_event_id"}}, DoNothing: true}).Create(&log)
		if result.Error != nil {
			return result.Error
		}
	}
	var existing Log
	if err := query.Where("wallet_event_id = ?", event.EventKey).First(&existing).Error; err != nil {
		return err
	}
	var existingOther, expectedOther map[string]any
	if err := common.UnmarshalJsonStr(existing.Other, &existingOther); err != nil {
		return fmt.Errorf("voice wallet log metadata is invalid: %s: %w", event.EventKey, err)
	}
	if err := common.UnmarshalJsonStr(log.Other, &expectedOther); err != nil {
		return err
	}
	if existing.UserId != log.UserId || existing.Type != log.Type || existing.Content != log.Content ||
		!reflect.DeepEqual(existingOther, expectedOther) || existing.CreatedAt != log.CreatedAt || existing.Username != log.Username {
		return fmt.Errorf("voice wallet log identity conflict: %s", event.EventKey)
	}
	return nil
}

func projectVoiceWalletEvent(ctx context.Context, event *VoiceWalletEvent) error {
	if common.BatchUpdateEnabled {
		return ErrVoiceWalletBatchMode
	}
	if event.CacheAppliedAt == 0 {
		if common.RedisEnabled {
			if err := common.RDB.Del(ctx, getUserCacheKey(event.UserID)).Err(); err != nil {
				return err
			}
		}
		if err := updateVoiceWalletClaim(ctx, event, map[string]any{"cache_applied_at": common.GetTimestamp()}); err != nil {
			return err
		}
	}
	if event.LogAppliedAt == 0 {
		if err := recordVoiceWalletLog(ctx, event); err != nil {
			return err
		}
		if err := updateVoiceWalletClaim(ctx, event, map[string]any{"log_applied_at": common.GetTimestamp()}); err != nil {
			return err
		}
	}
	return updateVoiceWalletClaim(ctx, event, map[string]any{
		"status": VoiceWalletEventComplete, "lease_token": "", "lease_until": 0, "last_error": "",
	})
}

// RecoverVoiceWalletEvents reclaims expired leases and retries durable effects.
// No database transaction is held across cache or separate log-database I/O.
func RecoverVoiceWalletEvents(ctx context.Context, limit int) (int, error) {
	if common.BatchUpdateEnabled {
		return 0, ErrVoiceWalletBatchMode
	}
	if limit <= 0 {
		return 0, nil
	}
	limit = min(limit, 500)
	now := common.GetTimestamp()
	var ids []int64
	if err := DB.WithContext(ctx).Model(&VoiceWalletEvent{}).
		Where("available_at <= ? AND (status = ? OR (status = ? AND lease_until <= ?))", now, VoiceWalletEventPending, VoiceWalletEventProcessing, now).
		Order("id").Limit(limit).Pluck("id", &ids).Error; err != nil {
		return 0, err
	}
	completed := 0
	var failures []error
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return completed, errors.Join(append(failures, err)...)
		}
		event, err := claimVoiceWalletEvent(ctx, id)
		if err != nil {
			failures = append(failures, err)
			continue
		}
		if event == nil {
			continue
		}
		effectCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		err = projectVoiceWalletEvent(effectCtx, event)
		cancel()
		if err == nil {
			completed++
			continue
		}
		failures = append(failures, fmt.Errorf("voice wallet event %s: %w", event.EventKey, err))
		attempts := event.Attempts + 1
		status := VoiceWalletEventPending
		if attempts >= voiceWalletMaxAttempts {
			status = VoiceWalletEventBlocked
			common.SysError(common.LogText("voice wallet event %s blocked after %d attempts: %s", event.EventKey, attempts, err.Error()))
		}
		backoff := min(int64(3600), int64(5)<<min(event.Attempts, 10))
		backoff += rand.Int64N(backoff/2 + 1)
		message := []rune(err.Error())
		if len(message) > 2000 {
			message = message[:2000]
		}
		if retryErr := updateVoiceWalletClaim(ctx, event, map[string]any{
			"status": status, "attempts": attempts, "available_at": common.GetTimestamp() + backoff,
			"lease_token": "", "lease_until": 0, "last_error": string(message),
		}); retryErr != nil {
			failures = append(failures, retryErr)
		}
	}
	return completed, errors.Join(failures...)
}
