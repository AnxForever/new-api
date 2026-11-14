package model

import "errors"

const (
	AssistantTicketStatusOpen     = "open"
	AssistantTicketStatusResolved = "resolved"
)

// AssistantSupportTicket is a question the assistant could not answer and the
// user chose to leave for a human. Text fields are sanitized and truncated by
// the controller before they reach this table.
type AssistantSupportTicket struct {
	Id             string `json:"id" gorm:"type:varchar(36);primaryKey"`
	UserId         int    `json:"user_id" gorm:"not null;index:idx_assistant_ticket_user_status,priority:1"`
	Status         string `json:"status" gorm:"type:varchar(16);not null;index:idx_assistant_ticket_status_created,priority:1"`
	Question       string `json:"question" gorm:"type:text"`
	AnswerSnapshot string `json:"answer_snapshot" gorm:"type:text"`
	Sources        string `json:"sources" gorm:"type:text"`
	Attachments    string `json:"attachments" gorm:"type:text"`
	Resolution     string `json:"resolution" gorm:"type:text"`
	ResolvedBy     int    `json:"resolved_by" gorm:"bigint;not null;default:0"`
	CreatedAt      int64  `json:"created_at" gorm:"bigint;not null;index:idx_assistant_ticket_status_created,priority:2"`
	UpdatedAt      int64  `json:"updated_at" gorm:"bigint;not null"`
	ResolvedAt     int64  `json:"resolved_at" gorm:"bigint;not null;default:0"`
}

func (AssistantSupportTicket) TableName() string {
	return "assistant_support_tickets"
}

func CreateAssistantSupportTicket(ticket *AssistantSupportTicket) error {
	return DB.Create(ticket).Error
}

// GetOpenAssistantSupportTicket returns the oldest open ticket for a user so
// follow-up messages are appended instead of creating a second ticket.
func GetOpenAssistantSupportTicket(userId int) (*AssistantSupportTicket, error) {
	var ticket AssistantSupportTicket
	err := DB.Where("user_id = ? AND status = ?", userId, AssistantTicketStatusOpen).
		Order("created_at ASC").First(&ticket).Error
	if err != nil {
		return nil, err
	}
	return &ticket, nil
}

// GetAssistantSupportTicket loads one ticket without a user scope. Only admin
// handlers may call it.
func GetAssistantSupportTicket(id string) (*AssistantSupportTicket, error) {
	var ticket AssistantSupportTicket
	err := DB.Where("id = ?", id).First(&ticket).Error
	if err != nil {
		return nil, err
	}
	return &ticket, nil
}

// AssistantSupportTicketView is the user's published support history. Keep it
// separate from the operator record so new internal fields cannot leak through
// a user endpoint when the underlying table changes.
type AssistantSupportTicketView struct {
	Id         string `json:"id"`
	Status     string `json:"status"`
	Question   string `json:"question"`
	Resolution string `json:"resolution"`
	CreatedAt  int64  `json:"created_at"`
	UpdatedAt  int64  `json:"updated_at"`
	ResolvedAt int64  `json:"resolved_at"`
}

var errAssistantSupportOwnerRequired = errors.New("support ticket owner is required")

// ListUserAssistantSupportTickets never accepts an unscoped query. Recent
// replies come first, with the id making equal timestamps stable across pages.
func ListUserAssistantSupportTickets(userID int, status string, offset, limit int) ([]AssistantSupportTicketView, int64, error) {
	if userID <= 0 {
		return nil, 0, errAssistantSupportOwnerRequired
	}
	if limit <= 0 {
		limit = 20
	}
	limit = min(limit, 100)
	query := DB.Model(&AssistantSupportTicket{}).Where("user_id = ?", userID)
	if status != "" {
		query = query.Where("status = ?", status)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	tickets := make([]AssistantSupportTicketView, 0)
	err := query.Select("id", "status", "question", "resolution", "created_at", "updated_at", "resolved_at").
		Order("updated_at DESC").Order("id DESC").Offset(max(offset, 0)).Limit(limit).Find(&tickets).Error
	for i := range tickets {
		tickets[i].restrictUnpublishedReply()
	}
	return tickets, total, err
}

// GetUserAssistantSupportTicket combines identity and object checks in the
// database query, rather than loading another user's operator record first.
func GetUserAssistantSupportTicket(userID int, id string) (*AssistantSupportTicketView, error) {
	if userID <= 0 {
		return nil, errAssistantSupportOwnerRequired
	}
	var ticket AssistantSupportTicketView
	err := DB.Model(&AssistantSupportTicket{}).
		Select("id", "status", "question", "resolution", "created_at", "updated_at", "resolved_at").
		Where("user_id = ? AND id = ?", userID, id).Take(&ticket).Error
	if err != nil {
		return nil, err
	}
	ticket.restrictUnpublishedReply()
	return &ticket, nil
}

func (ticket *AssistantSupportTicketView) restrictUnpublishedReply() {
	if ticket.Status != AssistantTicketStatusResolved {
		ticket.Resolution = ""
		ticket.ResolvedAt = 0
	}
}

func AppendAssistantSupportTicketFollowUp(id string, question, attachments string, now int64) error {
	return DB.Model(&AssistantSupportTicket{}).
		Where("id = ? AND status = ?", id, AssistantTicketStatusOpen).
		Updates(map[string]any{
			"question":    question,
			"attachments": attachments,
			"updated_at":  now,
		}).Error
}

func UpdateAssistantSupportTicketSnapshot(id, answer, sources string, now int64) error {
	return DB.Model(&AssistantSupportTicket{}).
		Where("id = ? AND status = ?", id, AssistantTicketStatusOpen).
		Updates(map[string]any{
			"answer_snapshot": answer,
			"sources":         sources,
			"updated_at":      now,
		}).Error
}

func ListAssistantSupportTickets(status string, offset, limit int) ([]AssistantSupportTicket, int64, error) {
	query := DB.Model(&AssistantSupportTicket{})
	if status != "" {
		query = query.Where("status = ?", status)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var tickets []AssistantSupportTicket
	err := query.Order("created_at DESC").Offset(offset).Limit(limit).Find(&tickets).Error
	return tickets, total, err
}

// ResolveAssistantSupportTicket only transitions an open ticket. A second
// resolve returns false so the handler can answer 409.
func ResolveAssistantSupportTicket(id string, resolvedBy int, resolution string, now int64) (bool, error) {
	result := DB.Model(&AssistantSupportTicket{}).
		Where("id = ? AND status = ?", id, AssistantTicketStatusOpen).
		Updates(map[string]any{
			"status":      AssistantTicketStatusResolved,
			"resolution":  resolution,
			"resolved_by": resolvedBy,
			"resolved_at": now,
			"updated_at":  now,
		})
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected > 0, nil
}
