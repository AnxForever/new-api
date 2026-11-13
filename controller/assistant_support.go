package controller

import (
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service/assistant"
	"github.com/QuantumNous/new-api/setting/assistant_setting"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

const (
	// Sanitized question + answer may be 6000 runes; in UTF-8 that can exceed
	// 16 KiB before truncation, so allow a little headroom for the envelope.
	assistantSupportJSONBytes  = 64 * 1024
	assistantFeedbackDailyCap  = 30
	assistantTicketDailyCap    = 5
	assistantTicketQuestionCap = 4000
	assistantTicketSourcesCap  = 2000
	assistantTicketMaxSources  = 3
)

// assistantSupportCooldownMessage is the fixed line shown while a user waits
// for the human reply. The browser maps this key through its i18n catalog.
const assistantSupportCooldownMessage = "Transferred to a human. The assistant will resume shortly."

// serveAssistantSupportCooldown writes the same SSE frame sequence as a normal
// turn while the user is in the post-handoff cooldown. It never calls the
// model and never spends the daily quota, which is why AssistantChat calls it
// before AcquireDaily.
func serveAssistantSupportCooldown(c *gin.Context, userID int, cfg assistant_setting.AssistantSetting, remaining time.Duration) {
	snapshot := assistant.PeekDaily(c.Request.Context(), userID, cfg.DailyLimit)
	ticketID := ""
	if ticket, err := model.GetOpenAssistantSupportTicket(userID); err == nil && ticket != nil {
		ticketID = ticket.Id
	}

	header := c.Writer.Header()
	header.Set("Content-Type", "text/event-stream; charset=utf-8")
	header.Set("Cache-Control", "no-cache, no-store")
	header.Set("Connection", "keep-alive")
	header.Set("X-Accel-Buffering", "no")
	c.Writer.WriteHeader(http.StatusOK)
	c.Writer.Flush()

	if err := writeAssistantEvent(c, assistant.EventMeta, map[string]any{
		"remaining": snapshot.Limit - snapshot.Used,
		"limit":     snapshot.Limit,
		"reset_at":  snapshot.ResetAt.Unix(),
	}); err != nil {
		return
	}
	delta := map[string]any{"message_key": assistantSupportCooldownMessage}
	if ticketID != "" {
		delta["support"] = map[string]any{
			"ticket_id":      ticketID,
			"cooldown_until": time.Now().Add(remaining).Unix(),
		}
	}
	_ = writeAssistantEvent(c, assistant.EventDelta, delta)
	_ = writeAssistantEvent(c, assistant.EventDone, map[string]any{"finish_reason": "support_cooldown"})
}

// SubmitAssistantFeedback records whether one answer helped. It never creates
// a ticket or starts a cooldown; only an explicit human handoff does that.
func SubmitAssistantFeedback(c *gin.Context) {
	cfg := assistant_setting.GetSetting().Normalized()
	if !cfg.Enabled || !cfg.SupportEnabled {
		assistantJSONError(c, http.StatusForbidden, assistant.CodeDisabled, "Support feedback is disabled")
		return
	}
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		assistantJSONError(c, http.StatusUnauthorized, "login_required", "Sign in to chat")
		return
	}

	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, assistantSupportJSONBytes)
	var body struct {
		TurnId   string `json:"turn_id"`
		Verdict  string `json:"verdict"`
		Question string `json:"question"`
		Answer   string `json:"answer"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid feedback")
		return
	}
	turnID := strings.TrimSpace(body.TurnId)
	if turnID == "" || len(turnID) > 64 {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid feedback")
		return
	}
	if body.Verdict != model.AssistantFeedbackVerdictSolved && body.Verdict != model.AssistantFeedbackVerdictUnsolved {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid feedback")
		return
	}

	allowed, err := assistant.AcquireSupportAction(c.Request.Context(), identity.UserID, "feedback", assistantFeedbackDailyCap)
	if err != nil {
		assistantJSONError(c, http.StatusServiceUnavailable, assistant.CodeModelUnavailable, "Feedback is temporarily unavailable")
		return
	}
	if !allowed {
		assistantJSONError(c, http.StatusTooManyRequests, assistant.CodeSupportLimit, "Feedback limit reached")
		return
	}

	feedback := &model.AssistantFeedback{
		Id:       uuid.NewString(),
		UserId:   identity.UserID,
		TurnId:   turnID,
		Verdict:  body.Verdict,
		Question: assistant.SanitizeSupportText(body.Question, 2000),
		Answer:   assistant.SanitizeSupportText(body.Answer, assistant.MaxTicketAnswerRunes),
	}
	if err := model.UpsertAssistantFeedback(feedback); err != nil {
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to save feedback")
		return
	}
	// The verdict drives which questions get curated into the knowledge catalog,
	// so it is an auditable operator/user action. The question and answer text
	// never enter the audit table.
	model.RecordAuditLog(c, model.AuditLog{
		UserId: identity.UserID, Category: model.AuditCategoryOperation, Action: "assistant.feedback",
		Content: "Assistant answer feedback", Success: true, Status: http.StatusOK,
		Other: model.AuditOther{Op: &model.AuditOperation{Action: "assistant.feedback", Params: model.AuditFields{
			"turn_id": turnID, "verdict": body.Verdict,
		}}},
	})
	common.ApiSuccess(c, nil)
}

// CreateSupportTicket stores a user's question and up to three screenshots for
// the operator. While the user already has an open ticket the new details are
// appended to it instead of opening a second one.
func CreateSupportTicket(c *gin.Context) {
	cfg := assistant_setting.GetSetting().Normalized()
	if !cfg.Enabled || !cfg.SupportEnabled {
		assistantJSONError(c, http.StatusForbidden, assistant.CodeDisabled, "Human support is disabled")
		return
	}
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		assistantJSONError(c, http.StatusUnauthorized, "login_required", "Sign in to chat")
		return
	}

	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, assistant.MaxSupportBodyBytes)
	if err := c.Request.ParseMultipartForm(1 << 20); err != nil {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Question or screenshots are too large")
		return
	}
	question := assistant.SanitizeSupportText(c.PostForm("question"), assistant.MaxTicketQuestionRunes)
	if question == "" {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Question is required")
		return
	}
	answer := assistant.SanitizeSupportText(c.PostForm("answer"), assistant.MaxTicketAnswerRunes)
	sources := normalizeSupportSources(c.PostForm("sources"))

	uploads, err := readSupportUploads(c)
	if err != nil {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, err.Error())
		return
	}

	allowed, err := assistant.AcquireSupportAction(c.Request.Context(), identity.UserID, "ticket", assistantTicketDailyCap)
	if err != nil {
		assistantJSONError(c, http.StatusServiceUnavailable, assistant.CodeModelUnavailable, "Human support is temporarily unavailable")
		return
	}
	if !allowed {
		assistantJSONError(c, http.StatusTooManyRequests, assistant.CodeSupportLimit, "Ticket limit reached")
		return
	}

	existing, existingErr := model.GetOpenAssistantSupportTicket(identity.UserID)
	if existingErr != nil && !errors.Is(existingErr, gorm.ErrRecordNotFound) {
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to save the ticket")
		return
	}
	attachments, saveErr := saveSupportUploads(identity.UserID, uploads)
	if saveErr != nil {
		removeSupportUploads(attachments)
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to save screenshots")
		return
	}

	now := time.Now().Unix()
	deduped := existing != nil
	ticketID := ""
	if existing != nil {
		ticketID = existing.Id
		mergedQuestion := question
		if strings.TrimSpace(existing.Question) != "" {
			mergedQuestion = existing.Question + "\n\n---\n\n" + question
		}
		mergedQuestion = assistant.SanitizeSupportText(mergedQuestion, assistantTicketQuestionCap)
		mergedAttachments := append(decodeSupportAttachments(existing.Attachments), attachments...)
		if err := model.AppendAssistantSupportTicketFollowUp(ticketID, mergedQuestion,
			encodeSupportAttachments(mergedAttachments), now); err != nil {
			removeSupportUploads(attachments)
			assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to save the ticket")
			return
		}
		if strings.TrimSpace(existing.AnswerSnapshot) == "" && answer != "" {
			_ = model.UpdateAssistantSupportTicketSnapshot(ticketID, answer, sources, now)
		}
	} else {
		ticketID = uuid.NewString()
		ticket := &model.AssistantSupportTicket{
			Id:             ticketID,
			UserId:         identity.UserID,
			Status:         model.AssistantTicketStatusOpen,
			Question:       question,
			AnswerSnapshot: answer,
			Sources:        sources,
			Attachments:    encodeSupportAttachments(attachments),
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		if err := model.CreateAssistantSupportTicket(ticket); err != nil {
			removeSupportUploads(attachments)
			assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to save the ticket")
			return
		}
	}

	until := assistant.SetSupportCooldown(c.Request.Context(), identity.UserID, cfg.SupportCooldownMinutes)
	common.ApiSuccess(c, gin.H{
		"ticket_id":      ticketID,
		"deduped":        deduped,
		"cooldown_until": until.Unix(),
	})
}

func ListAssistantSupportTickets(c *gin.Context) {
	status := strings.TrimSpace(c.Query("status"))
	if status != "" && status != model.AssistantTicketStatusOpen && status != model.AssistantTicketStatusResolved {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid status")
		return
	}
	pageInfo := common.GetPageQuery(c)
	tickets, total, err := model.ListAssistantSupportTickets(status, pageInfo.GetStartIdx(), pageInfo.GetPageSize())
	if err != nil {
		common.ApiError(c, err)
		return
	}
	pageInfo.SetTotal(int(total))
	pageInfo.SetItems(tickets)
	common.ApiSuccess(c, pageInfo)
}

func ResolveAssistantSupportTicket(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, assistantSupportJSONBytes)
	var body struct {
		Resolution string `json:"resolution"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid resolution")
		return
	}
	resolution := assistant.SanitizeSupportText(body.Resolution, assistant.MaxTicketResolutionRunes)
	if resolution == "" {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Resolution is required")
		return
	}
	// PAT-authenticated admins have no dashboard session, so fall back to the
	// plain user id for the audit column instead of recording 0.
	resolvedBy := c.GetInt("id")
	if identity, ok := middleware.GetSessionAuthIdentity(c); ok && identity.UserID > 0 {
		resolvedBy = identity.UserID
	}
	ticketID := c.Param("id")
	if _, err := model.GetAssistantSupportTicket(ticketID); err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			assistantJSONError(c, http.StatusNotFound, "action_not_found", "This ticket was not found")
			return
		}
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to load the ticket")
		return
	}
	ok, err := model.ResolveAssistantSupportTicket(ticketID, resolvedBy, resolution, time.Now().Unix())
	if err != nil {
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to resolve the ticket")
		return
	}
	if !ok {
		assistantJSONError(c, http.StatusConflict, "action_already_used", "This ticket was already resolved")
		return
	}
	model.RecordAuditLog(c, model.AuditLog{
		UserId: resolvedBy, Username: c.GetString("username"), ActorRole: c.GetInt("role"),
		Category: model.AuditCategoryOperation, Action: "assistant.resolve_support_ticket",
		Content: "Support ticket resolved", Success: true, Status: http.StatusOK,
		Other: model.AuditOther{Op: &model.AuditOperation{Action: "assistant.resolve_support_ticket", Params: model.AuditFields{
			"ticket_id": ticketID,
		}}},
	})
	common.ApiSuccess(c, nil)
}

// GetAssistantSupportAttachment streams one screenshot to an admin. Paths come
// from the ticket row and are re-validated against the storage root.
func GetAssistantSupportAttachment(c *gin.Context) {
	ticket, err := model.GetAssistantSupportTicket(c.Param("id"))
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			assistantJSONError(c, http.StatusNotFound, "action_not_found", "This ticket was not found")
			return
		}
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Failed to load the ticket")
		return
	}
	index, convErr := strconv.Atoi(c.Param("index"))
	attachments := decodeSupportAttachments(ticket.Attachments)
	if convErr != nil || index < 0 || index >= len(attachments) {
		assistantJSONError(c, http.StatusNotFound, "action_not_found", "This screenshot was not found")
		return
	}
	abs, ok := assistant.SupportImagePath(attachments[index])
	if !ok {
		assistantJSONError(c, http.StatusNotFound, "action_not_found", "This screenshot was not found")
		return
	}
	c.File(abs)
}

type supportUpload struct {
	contentType string
	data        []byte
}

var (
	errSupportTooManyImages    = errors.New("Too many screenshots")
	errSupportImageTooLarge    = errors.New("Screenshot is too large")
	errSupportImageUnreadable  = errors.New("Screenshot could not be read")
	errSupportUnsupportedImage = errors.New("Only PNG, JPEG or WebP screenshots are supported")
)

func readSupportUploads(c *gin.Context) ([]supportUpload, error) {
	headers := c.Request.MultipartForm.File["images"]
	if len(headers) == 0 {
		headers = c.Request.MultipartForm.File["images[]"]
	}
	if len(headers) > assistant.MaxSupportImages {
		return nil, errSupportTooManyImages
	}
	uploads := make([]supportUpload, 0, len(headers))
	for _, header := range headers {
		if header.Size > assistant.MaxSupportImageBytes {
			return nil, errSupportImageTooLarge
		}
		file, err := header.Open()
		if err != nil {
			return nil, errSupportImageUnreadable
		}
		data, readErr := io.ReadAll(io.LimitReader(file, assistant.MaxSupportImageBytes+1))
		file.Close()
		if readErr != nil {
			return nil, errSupportImageUnreadable
		}
		if len(data) == 0 || len(data) > assistant.MaxSupportImageBytes {
			return nil, errSupportImageTooLarge
		}
		contentType := http.DetectContentType(data)
		if _, ok := assistant.SupportImageExt(contentType); !ok {
			return nil, errSupportUnsupportedImage
		}
		uploads = append(uploads, supportUpload{contentType: contentType, data: data})
	}
	return uploads, nil
}

func saveSupportUploads(userId int, uploads []supportUpload) ([]string, error) {
	paths := make([]string, 0, len(uploads))
	for _, upload := range uploads {
		rel, err := assistant.SaveSupportImage(userId, upload.contentType, upload.data)
		if err != nil {
			return paths, err
		}
		paths = append(paths, rel)
	}
	return paths, nil
}

func removeSupportUploads(paths []string) {
	for _, rel := range paths {
		_ = assistant.DeleteSupportImage(rel)
	}
}

func normalizeSupportSources(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > assistantTicketSourcesCap || !strings.HasPrefix(raw, "[") {
		return ""
	}
	var items []struct {
		Id    string `json:"id"`
		Title string `json:"title"`
	}
	if common.Unmarshal([]byte(raw), &items) != nil || len(items) > assistantTicketMaxSources {
		return ""
	}
	cleaned := make([]map[string]string, 0, len(items))
	for _, item := range items {
		id := strings.TrimSpace(item.Id)
		title := assistant.SanitizeSupportText(item.Title, 120)
		if id == "" || len(id) > 64 || title == "" {
			continue
		}
		cleaned = append(cleaned, map[string]string{"id": id, "title": title})
	}
	encoded, err := common.Marshal(cleaned)
	if err != nil || len(encoded) > assistantTicketSourcesCap {
		return ""
	}
	return string(encoded)
}

func encodeSupportAttachments(paths []string) string {
	if len(paths) == 0 {
		return ""
	}
	encoded, err := common.Marshal(paths)
	if err != nil {
		return ""
	}
	return string(encoded)
}

func decodeSupportAttachments(raw string) []string {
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
