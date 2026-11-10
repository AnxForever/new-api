package model

import (
	"errors"

	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"
)

const (
	AssistantActionStatusPending   = "pending"
	AssistantActionStatusExecuting = "executing"
	AssistantActionStatusDone      = "done"
	AssistantActionStatusFailed    = "failed"
	AssistantActionStatusCancelled = "cancelled"
	AssistantActionStatusExpired   = "expired"

	AssistantActionKindCreateAPIKey = "create_api_key"
)

// AssistantPendingAction stores a write action proposed by the assistant. The
// model can only propose; the user must confirm in the UI before anything is
// executed. The request payload is kept server-side so a confirmation cannot
// smuggle different arguments.
type AssistantPendingAction struct {
	Id         string `json:"id" gorm:"type:varchar(36);primaryKey"`
	UserId     int    `json:"user_id" gorm:"not null;index:idx_assistant_action_user_status,priority:1"`
	Kind       string `json:"kind" gorm:"type:varchar(32);not null"`
	Payload    string `json:"payload" gorm:"type:text;not null"`
	NonceHash  string `json:"-" gorm:"type:varchar(64);not null"`
	Status     string `json:"status" gorm:"type:varchar(16);not null;index:idx_assistant_action_user_status,priority:2"`
	ExpiresAt  int64  `json:"expires_at" gorm:"bigint;not null;index:idx_assistant_action_user_status,priority:3"`
	CreatedAt  int64  `json:"created_at" gorm:"bigint;not null"`
	ConsumedAt int64  `json:"consumed_at" gorm:"bigint;not null;default:0"`
}

func (AssistantPendingAction) TableName() string {
	return "assistant_pending_actions"
}

func CreateAssistantPendingAction(action *AssistantPendingAction) error {
	return DB.Create(action).Error
}

// InsertAssistantToken avoids SQL logging of the freshly generated credential
// if an insert fails or the operator has enabled verbose database logging.
func InsertAssistantToken(token *Token) error {
	return DB.Session(&gorm.Session{Logger: gormlogger.Discard}).Create(token).Error
}

// GetAssistantPendingAction always scopes by user so one user's action id can
// never be used by another user.
func GetAssistantPendingAction(id string, userId int) (*AssistantPendingAction, error) {
	var action AssistantPendingAction
	err := DB.Where("id = ? AND user_id = ?", id, userId).First(&action).Error
	if err != nil {
		return nil, err
	}
	return &action, nil
}

// ClaimAssistantPendingAction atomically moves pending -> executing. A second
// concurrent or replayed confirmation updates zero rows.
func ClaimAssistantPendingAction(id string, userId int, now int64) (bool, error) {
	result := DB.Model(&AssistantPendingAction{}).
		Where("id = ? AND user_id = ? AND status = ? AND expires_at > ?",
			id, userId, AssistantActionStatusPending, now).
		Updates(map[string]any{
			"status":      AssistantActionStatusExecuting,
			"consumed_at": now,
		})
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected == 1, nil
}

func FinishAssistantPendingAction(id string, status string) error {
	return DB.Model(&AssistantPendingAction{}).
		Where("id = ? AND status = ?", id, AssistantActionStatusExecuting).
		Update("status", status).Error
}

// CancelAssistantPendingAction only cancels an untouched pending action.
func CancelAssistantPendingAction(id string, userId int) (bool, error) {
	result := DB.Model(&AssistantPendingAction{}).
		Where("id = ? AND user_id = ? AND status = ?", id, userId, AssistantActionStatusPending).
		Update("status", AssistantActionStatusCancelled)
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected == 1, nil
}

// ExpireAssistantPendingActions lazily marks overdue actions. It is best-effort
// housekeeping; claim already rejects expired rows, so correctness never
// depends on this running.
func ExpireAssistantPendingActions(now int64) error {
	return DB.Model(&AssistantPendingAction{}).
		Where("status = ? AND expires_at <= ?", AssistantActionStatusPending, now).
		Update("status", AssistantActionStatusExpired).Error
}

func IsAssistantActionNotFound(err error) bool {
	return errors.Is(err, gorm.ErrRecordNotFound)
}
