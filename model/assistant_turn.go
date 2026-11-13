package model

import "strings"

// AssistantTurn is one assistant turn, persisted permanently as the operator's
// quality-review record: the question the user asked, the answer the assistant
// produced, which reviewed sources were offered, which tools ran, how long the
// turn took and how it ended. The controller sanitizes both text fields, so
// they never contain credentials or contact details. This table is deliberately
// kept forever and its text must never be copied into logs or audit rows.
type AssistantTurn struct {
	Id             int64  `json:"id" gorm:"primaryKey;autoIncrement"`
	UserId         int    `json:"user_id" gorm:"not null;index:idx_assistant_turn_user_created,priority:1"`
	TurnId         string `json:"turn_id" gorm:"type:varchar(64);not null;index"`
	ConversationId string `json:"conversation_id" gorm:"type:varchar(64);index:idx_assistant_turn_conversation_created,priority:1"`
	Question       string `json:"question" gorm:"type:text"`
	Answer         string `json:"answer" gorm:"type:text"`
	Sources        string `json:"sources" gorm:"type:text"`
	Tools          string `json:"tools" gorm:"type:text"`
	FinishReason   string `json:"finish_reason" gorm:"type:varchar(32);not null;index"`
	LatencyMs      int    `json:"latency_ms"`
	CreatedAt      int64  `json:"created_at" gorm:"bigint;not null;index:idx_assistant_turn_user_created,priority:2;index:idx_assistant_turn_conversation_created,priority:2;index:idx_assistant_turn_created"`
}

func (AssistantTurn) TableName() string {
	return "assistant_turns"
}

func RecordAssistantTurn(turn *AssistantTurn) error {
	return DB.Create(turn).Error
}

// AssistantTurnVerdictNone filters turns the user never rated. The other two
// values come from AssistantFeedback.
const AssistantTurnVerdictNone = "none"

// AssistantTurnFilter is the admin review query. Zero values mean "no filter".
type AssistantTurnFilter struct {
	UserID         int
	ConversationID string
	FinishReason   string
	Verdict        string
	Keyword        string
	StartTimestamp int64
	EndTimestamp   int64
}

// AssistantTurnRow is a flat scan target: GORM cannot reliably fill an embedded
// struct through a JOIN, and the admin page needs the user name and the user's
// verdict next to each turn.
type AssistantTurnRow struct {
	Id              int64  `json:"id"`
	UserId          int    `json:"user_id"`
	TurnId          string `json:"turn_id"`
	ConversationId  string `json:"conversation_id"`
	Question        string `json:"question"`
	Answer          string `json:"answer"`
	Sources         string `json:"sources"`
	Tools           string `json:"tools"`
	FinishReason    string `json:"finish_reason"`
	LatencyMs       int    `json:"latency_ms"`
	CreatedAt       int64  `json:"created_at"`
	Username        string `json:"username"`
	FeedbackVerdict string `json:"feedback_verdict"`
}

// ListAssistantTurns returns one page of review rows plus the total count.
// Feedback is unique on (user_id, turn_id) and users.id is a primary key, so the
// LEFT JOINs cannot duplicate a turn.
func ListAssistantTurns(filter AssistantTurnFilter, offset, limit int) ([]AssistantTurnRow, int64, error) {
	query := DB.Table("assistant_turns").
		Joins("LEFT JOIN assistant_feedback AS af ON af.user_id = assistant_turns.user_id AND af.turn_id = assistant_turns.turn_id").
		Joins("LEFT JOIN users AS u ON u.id = assistant_turns.user_id")

	if filter.UserID > 0 {
		query = query.Where("assistant_turns.user_id = ?", filter.UserID)
	}
	if filter.ConversationID != "" {
		query = query.Where("assistant_turns.conversation_id = ?", filter.ConversationID)
	}
	if filter.FinishReason != "" {
		query = query.Where("assistant_turns.finish_reason = ?", filter.FinishReason)
	}
	switch filter.Verdict {
	case AssistantFeedbackVerdictSolved, AssistantFeedbackVerdictUnsolved:
		query = query.Where("af.verdict = ?", filter.Verdict)
	case AssistantTurnVerdictNone:
		query = query.Where("af.verdict IS NULL")
	}
	if filter.StartTimestamp > 0 {
		query = query.Where("assistant_turns.created_at >= ?", filter.StartTimestamp)
	}
	if filter.EndTimestamp > 0 {
		query = query.Where("assistant_turns.created_at <= ?", filter.EndTimestamp)
	}
	if keyword := strings.TrimSpace(filter.Keyword); keyword != "" {
		pattern := "%" + escapeAssistantTurnLike(strings.ToLower(keyword)) + "%"
		query = query.Where(
			"(LOWER(assistant_turns.question) LIKE ? ESCAPE '!' OR LOWER(COALESCE(assistant_turns.answer, '')) LIKE ? ESCAPE '!')",
			pattern, pattern,
		)
	}

	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}

	if limit <= 0 || limit > 100 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}

	var rows []AssistantTurnRow
	err := query.
		Select(`assistant_turns.id, assistant_turns.user_id, assistant_turns.turn_id,
			COALESCE(assistant_turns.conversation_id, '') AS conversation_id,
			assistant_turns.question,
			COALESCE(assistant_turns.answer, '') AS answer,
			assistant_turns.sources, assistant_turns.tools, assistant_turns.finish_reason,
			assistant_turns.latency_ms, assistant_turns.created_at,
			COALESCE(u.username, '') AS username,
			COALESCE(af.verdict, '') AS feedback_verdict`).
		Order("assistant_turns.created_at DESC, assistant_turns.id DESC").
		Offset(offset).Limit(limit).
		Scan(&rows).Error
	return rows, total, err
}

// escapeAssistantTurnLike treats the keyword as a literal substring. "!" is the
// escape character because MySQL string literals consume backslashes.
func escapeAssistantTurnLike(value string) string {
	return strings.NewReplacer("!", "!!", "%", "!%", "_", "!_").Replace(value)
}
