package model

// AssistantTurn is one answered (or refused) assistant turn. It exists so the
// operator can measure coverage and failure modes without reading chat text
// from logs: which reviewed sources were offered, which tools ran, how long the
// turn took and how it ended. The question is stored sanitized and truncated.
type AssistantTurn struct {
	Id           int64  `json:"id" gorm:"primaryKey;autoIncrement"`
	UserId       int    `json:"user_id" gorm:"not null;index:idx_assistant_turn_user_created,priority:1"`
	TurnId       string `json:"turn_id" gorm:"type:varchar(64);not null;index"`
	Question     string `json:"question" gorm:"type:text"`
	Sources      string `json:"sources" gorm:"type:text"`
	Tools        string `json:"tools" gorm:"type:text"`
	FinishReason string `json:"finish_reason" gorm:"type:varchar(32);not null;index"`
	LatencyMs    int    `json:"latency_ms"`
	CreatedAt    int64  `json:"created_at" gorm:"bigint;not null;index:idx_assistant_turn_user_created,priority:2"`
}

func (AssistantTurn) TableName() string {
	return "assistant_turns"
}

func RecordAssistantTurn(turn *AssistantTurn) error {
	return DB.Create(turn).Error
}
