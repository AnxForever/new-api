package assistant

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

const (
	// Separate per-user daily budgets so one account cannot flood the operator
	// inbox with tickets or ratings.
	SupportFeedbackDailyLimit = 30
	SupportTicketDailyLimit   = 5
	// A follow-up appends to the existing question, so the merged text may be
	// longer than one fresh question.
	MaxTicketQuestionAppendRunes  = 4000
	DefaultSupportCooldownMinutes = 10
)

// SupportTicketInput carries already normalized text and saved attachment
// paths. Callers sanitize before calling; the service only bounds the append.
type SupportTicketInput struct {
	UserID          int
	Question        string
	Answer          string
	Sources         string
	Attachments     []string
	CooldownMinutes int
}

// SupportTicketResult reports where the details landed.
type SupportTicketResult struct {
	TicketID      string
	Deduped       bool
	CooldownUntil int64
}

// OpenSupportTicket stores the details on the user's open ticket, or opens a
// new one when none exists, then starts the handoff cooldown. The assistant
// tool and the multipart controller both go through this path so a question
// raised in chat and one submitted through the form end up in the same inbox.
func OpenSupportTicket(ctx context.Context, in SupportTicketInput) (SupportTicketResult, error) {
	existing, err := model.GetOpenAssistantSupportTicket(in.UserID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return SupportTicketResult{}, err
	}

	now := time.Now().Unix()
	result := SupportTicketResult{Deduped: existing != nil}
	if existing != nil {
		result.TicketID = existing.Id
		merged := in.Question
		if strings.TrimSpace(existing.Question) != "" {
			merged = existing.Question + "\n\n---\n\n" + in.Question
		}
		merged = SanitizeSupportText(merged, MaxTicketQuestionAppendRunes)
		attachments := append(DecodeSupportAttachments(existing.Attachments), in.Attachments...)
		if err := model.AppendAssistantSupportTicketFollowUp(result.TicketID, merged,
			EncodeSupportAttachments(attachments), now); err != nil {
			return SupportTicketResult{}, err
		}
		if strings.TrimSpace(existing.AnswerSnapshot) == "" && in.Answer != "" {
			_ = model.UpdateAssistantSupportTicketSnapshot(result.TicketID, in.Answer, in.Sources, now)
		}
	} else {
		result.TicketID = uuid.NewString()
		ticket := &model.AssistantSupportTicket{
			Id:             result.TicketID,
			UserId:         in.UserID,
			Status:         model.AssistantTicketStatusOpen,
			Question:       in.Question,
			AnswerSnapshot: in.Answer,
			Sources:        in.Sources,
			Attachments:    EncodeSupportAttachments(in.Attachments),
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		if err := model.CreateAssistantSupportTicket(ticket); err != nil {
			return SupportTicketResult{}, err
		}
	}

	minutes := in.CooldownMinutes
	if minutes <= 0 {
		minutes = DefaultSupportCooldownMinutes
	}
	if until := SetSupportCooldown(ctx, in.UserID, minutes); !until.IsZero() {
		result.CooldownUntil = until.Unix()
	}
	return result, nil
}

func EncodeSupportAttachments(paths []string) string {
	if len(paths) == 0 {
		return ""
	}
	encoded, err := common.Marshal(paths)
	if err != nil {
		return ""
	}
	return string(encoded)
}

func DecodeSupportAttachments(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" || !strings.HasPrefix(raw, "[") {
		return nil
	}
	var paths []string
	if common.Unmarshal([]byte(raw), &paths) != nil {
		return nil
	}
	return paths
}
