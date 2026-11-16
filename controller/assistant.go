package controller

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service/assistant"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/system_setting"

	"github.com/gin-gonic/gin"
)

// assistantMaxBodyBytes bounds one chat request. Screenshots arrive as base64
// data URLs, so the limit must cover MaxChatImages of nearly MaxChatImageBytes
// each plus the text history.
const assistantMaxBodyBytes = 6 << 20

// AssistantChat streams one assistant turn.
func AssistantChat(c *gin.Context) {
	cfg := assistant_setting.GetSetting().Normalized()
	if !cfg.Enabled {
		assistantJSONError(c, http.StatusForbidden, assistant.CodeDisabled, "AI Assistant is disabled")
		return
	}
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		assistantJSONError(c, http.StatusUnauthorized, "login_required", "Sign in to chat")
		return
	}
	// Refuse a model that is explicitly priced above the configured ceiling
	// before spending the user's daily budget. Models without an explicit ratio
	// entry are skipped; the daily, output, tool and concurrency limits still
	// bound cost.
	if ratio, priced := assistant.ModelRatioFor(cfg.Model); priced && ratio > cfg.MaxModelRatio {
		common.SysError("assistant model ratio exceeds max_model_ratio")
		assistantJSONError(c, http.StatusServiceUnavailable, assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
		return
	}
	userID := identity.UserID
	userCache, err := model.GetUserCache(userID)
	if err != nil || userCache == nil || userCache.Status != common.UserStatusEnabled {
		assistantJSONError(c, http.StatusForbidden, "account_unavailable", "This account is unavailable")
		return
	}

	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, assistantMaxBodyBytes)
	var request assistant.ChatRequest
	if err := c.ShouldBindJSON(&request); err != nil {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid assistant request")
		return
	}
	if err := assistant.ValidateHistory(cfg, request.Messages); err != nil {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Messages must be nonempty and end with a user question")
		return
	}
	// Resolve the transcript ids once: assistantTurnID() mints a fresh value when
	// no request id is present, and both paths below must record the same ids.
	serverID := assistantTurnID(c)
	turnID, ok := assistantClientID(request.TurnId, serverID)
	if !ok {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid turn id")
		return
	}
	conversationID, ok := assistantClientID(request.ConversationId, serverID)
	if !ok {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid conversation id")
		return
	}

	// After a human handoff the assistant answers with a fixed message and does
	// not call the model, so it must not spend the daily budget either. This
	// branch runs before AcquireDaily and returns without touching usage.
	if cfg.SupportEnabled {
		if remaining, active := assistant.SupportCooldownRemaining(c.Request.Context(), userID); active {
			recordAssistantTurn(userID, conversationID, turnID, lastUserQuestion(request.Messages),
				assistantSupportCooldownMessage, nil, time.Now(), "support_cooldown")
			serveAssistantSupportCooldown(c, userID, cfg, remaining)
			return
		}
	}

	usage, err := assistant.AcquireDaily(c.Request.Context(), userID, cfg.DailyLimit)
	if err != nil {
		assistantJSONError(c, http.StatusServiceUnavailable, assistant.CodeModelUnavailable, "Assistant is temporarily unavailable")
		return
	}
	if !usage.Allowed {
		c.JSON(http.StatusTooManyRequests, gin.H{
			"success":     false,
			"code":        assistant.CodeDailyLimit,
			"message":     "Daily limit reached",
			"message_key": "Daily limit reached",
			"reset_at":    usage.ResetAt.Unix(),
			"limit":       usage.Limit,
		})
		return
	}

	releaseGlobal, acquired := assistant.AcquireGlobal(cfg.MaxConcurrent)
	if !acquired {
		assistant.ReleaseDaily(context.Background(), userID, usage)
		assistantJSONError(c, http.StatusTooManyRequests, assistant.CodeBusy, "Assistant is busy, please retry")
		return
	}
	defer releaseGlobal()

	releaseUser, userAcquired := assistant.AcquireInflight(userID, time.Duration(cfg.RequestTimeoutSeconds+30)*time.Second)
	if !userAcquired {
		assistant.ReleaseDaily(context.Background(), userID, usage)
		assistantJSONError(c, http.StatusTooManyRequests, assistant.CodeBusy, "Your previous question is still being processed")
		return
	}
	defer releaseUser()

	// SSE from here on: every failure must be an event, not a JSON body.
	header := c.Writer.Header()
	header.Set("Content-Type", "text/event-stream; charset=utf-8")
	header.Set("Cache-Control", "no-cache, no-store")
	header.Set("Connection", "keep-alive")
	header.Set("X-Accel-Buffering", "no")
	c.Writer.WriteHeader(http.StatusOK)
	c.Writer.Flush()

	// SSE writes must stay serialized once the heartbeat goroutine starts.
	var writeMu sync.Mutex
	emitted := false
	defer func() {
		if !emitted {
			assistant.ReleaseDaily(context.Background(), userID, usage)
		}
	}()
	// The transcript keeps the answer the assistant produced, including the
	// fixed clarification and fallback lines. Accumulate before writing: a
	// client disconnect makes writeAssistantEvent fail, but the reply was still
	// generated and the operator should be able to review it.
	var answer strings.Builder
	answerRunes := 0
	appendAnswer := func(text string) {
		if text == "" || answerRunes >= assistant.MaxTranscriptAnswerRunes {
			return
		}
		runes := []rune(text)
		if remaining := assistant.MaxTranscriptAnswerRunes - answerRunes; len(runes) > remaining {
			runes = runes[:remaining]
		}
		answer.WriteString(string(runes))
		answerRunes += len(runes)
	}
	emit := func(event assistant.Event) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		if event.Type == assistant.EventDelta {
			appendAnswer(assistantDeltaText(event.Data))
		}
		err := writeAssistantEvent(c, event.Type, event.Data)
		if err == nil && (event.Type == assistant.EventDelta || event.Type == assistant.EventConfirmation) {
			emitted = true
		}
		return err
	}
	if err := emit(assistant.Event{Type: assistant.EventMeta, Data: assistantQuotaFrame(usage)}); err != nil {
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), time.Duration(cfg.RequestTimeoutSeconds)*time.Second)
	defer cancel()

	// Tool rounds can exceed an idle threshold on the browser, proxy or CDN.
	// Comment frames keep the stream open without inventing protocol events.
	// The goroutine is joined before the handler returns so it can never touch
	// the pooled gin context afterwards.
	stopHeartbeat := make(chan struct{})
	heartbeatDone := make(chan struct{})
	defer func() {
		close(stopHeartbeat)
		<-heartbeatDone
	}()
	go func() {
		defer close(heartbeatDone)
		assistantHeartbeat(ctx, c, &writeMu, stopHeartbeat, cfg.StreamIdleTimeoutSeconds)
	}()

	trace := &assistant.TurnTrace{}
	runner := &assistant.Runner{
		Cfg:     cfg,
		UserID:  userID,
		BaseURL: assistantBaseURL(c),
		Client: &assistantModelClient{
			ginContext: c,
			userID:     userID,
			cfg:        cfg,
		},
		Emit:  emit,
		Trace: trace,
	}

	started := time.Now()
	runErr := runner.Run(ctx, request.Messages)
	if runErr != nil {
		code := assistant.CodeModelUnavailable
		message := "Assistant is temporarily unavailable"
		if assistantErr, ok := runErr.(*assistant.Error); ok {
			code = assistantErr.Code
			message = assistantErr.Message
		} else if ctx.Err() == context.DeadlineExceeded {
			code = assistant.CodeTimeout
			message = "Request timed out"
		}
		_ = emit(assistant.Event{Type: assistant.EventError, Data: map[string]any{
			"code": code, "message": message, "message_key": message,
		}})
	}
	recordAssistantTurn(userID, conversationID, turnID, lastUserQuestion(request.Messages),
		assistant.SanitizeSupportText(answer.String(), assistant.MaxTranscriptAnswerRunes), trace, started, "error")
}

// assistantQuotaFrame renders the quota event. Limit 0 means the site does not
// cap daily questions; the browser hides the counter for that value instead of
// showing an empty "—/0".
func assistantQuotaFrame(usage assistant.DailyUsage) map[string]any {
	remaining := 0
	if usage.Limit > 0 && usage.Limit > usage.Used {
		remaining = usage.Limit - usage.Used
	}
	return map[string]any{
		"remaining": remaining,
		"limit":     usage.Limit,
		"reset_at":  usage.ResetAt.Unix(),
	}
}

// assistantHeartbeat writes an SSE comment at half the configured idle
// threshold. Clients ignore comment frames, so this never affects the event
// protocol; it only prevents idle-connection timeouts during long tool rounds.
func assistantHeartbeat(ctx context.Context, c *gin.Context, mu *sync.Mutex, stop <-chan struct{}, idleSeconds int) {
	interval := time.Duration(idleSeconds) * time.Second / 2
	if interval < 2*time.Second {
		interval = 2 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-stop:
			return
		case <-ticker.C:
			mu.Lock()
			_, err := fmt.Fprint(c.Writer, ": keepalive\n\n")
			if err == nil {
				c.Writer.Flush()
			}
			mu.Unlock()
			if err != nil {
				return
			}
		}
	}
}

// assistantTurnID reuses the request id so a telemetry row can be matched to
// the gateway log line for the same HTTP request.
func assistantTurnID(c *gin.Context) string {
	if id := c.GetString(common.RequestIdKey); id != "" {
		return id
	}
	return common.NewRequestId()
}

// assistantClientID validates a browser-supplied conversation or turn id.
// An absent value falls back to the server id; a malformed value is rejected so
// it can never reach the varchar(64) columns or break grouping.
func assistantClientID(value, fallback string) (string, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		if len(fallback) > assistant.MaxPublicIDRunes {
			return fallback[:assistant.MaxPublicIDRunes], true
		}
		return fallback, true
	}
	if !assistant.ValidPublicID(value) {
		return "", false
	}
	return value, true
}

// assistantDeltaText extracts the user-visible text from a delta. Text deltas
// use map[string]string; the handoff card uses map[string]any without "text".
func assistantDeltaText(data any) string {
	switch value := data.(type) {
	case map[string]string:
		return value["text"]
	case map[string]any:
		if text, ok := value["text"].(string); ok {
			return text
		}
	}
	return ""
}

func lastUserQuestion(messages []assistant.ChatMessage) string {
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role == "user" {
			question := assistant.SanitizeSupportText(messages[i].Content, assistant.MaxTicketQuestionRunes)
			if count := len(messages[i].Images); count > 0 {
				question = strings.TrimSpace(question)
				if question == "" {
					question = "[screenshot]"
				}
				question = fmt.Sprintf("%s [attached %d screenshot(s)]", question, count)
				question = assistant.SanitizeSupportText(question, assistant.MaxTicketQuestionRunes)
			}
			return question
		}
	}
	return ""
}

// recordAssistantTurn writes the per-turn transcript row. Review data must
// never fail or delay the answer, so errors are only reported server-side and
// no message content is logged.
func recordAssistantTurn(userID int, conversationID, turnID, question, answer string, trace *assistant.TurnTrace, started time.Time, fallbackReason string) {
	reason := fallbackReason
	sources, tools := []byte("[]"), []byte("[]")
	if trace != nil {
		if trace.FinishReason != "" {
			reason = trace.FinishReason
		}
		if len(trace.Sources) > 0 {
			if data, err := common.Marshal(trace.Sources); err == nil {
				sources = data
			}
		}
		if len(trace.Tools) > 0 {
			if data, err := common.Marshal(trace.Tools); err == nil {
				tools = data
			}
		}
	}
	turn := &model.AssistantTurn{
		UserId:         userID,
		TurnId:         turnID,
		ConversationId: conversationID,
		Question:       question,
		Answer:         answer,
		Sources:        string(sources),
		Tools:          string(tools),
		FinishReason:   reason,
		LatencyMs:      int(time.Since(started).Milliseconds()),
		CreatedAt:      time.Now().Unix(),
	}
	if err := model.RecordAssistantTurn(turn); err != nil {
		common.SysError("failed to record assistant turn")
	}
}

// AssistantConfirmAction executes a proposed write action after the user has
// explicitly confirmed it in the UI.
func AssistantConfirmAction(c *gin.Context) {
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		assistantJSONError(c, http.StatusUnauthorized, "login_required", "Sign in to chat")
		return
	}
	actionID := c.Param("id")
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 4096)
	var body struct {
		Nonce string `json:"nonce"`
	}
	data, readErr := io.ReadAll(c.Request.Body)
	var fields map[string]common.RawMessage
	if readErr != nil || common.Unmarshal(data, &fields) != nil || len(fields) != 1 || fields["nonce"] == nil ||
		common.Unmarshal(data, &body) != nil || len(body.Nonce) != 43 {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid confirmation parameters")
		return
	}

	cfg := assistant_setting.GetSetting().Normalized()
	if !cfg.Enabled || !cfg.AllowWriteActions {
		assistantJSONError(c, http.StatusForbidden, assistant.CodeDisabled, "Automatic key creation is disabled")
		return
	}

	action, err := model.GetAssistantPendingAction(actionID, identity.UserID)
	if err != nil {
		if model.IsAssistantActionNotFound(err) {
			assistantJSONError(c, http.StatusNotFound, "action_not_found", "This action was not found")
		} else {
			assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Action failed, please retry")
		}
		return
	}
	if action.Status == model.AssistantActionStatusExpired {
		assistantJSONError(c, http.StatusGone, "action_expired", "This action expired")
		return
	}
	if action.Status != model.AssistantActionStatusPending {
		assistantJSONError(c, http.StatusConflict, "action_already_used", "This action has been processed")
		return
	}
	now := time.Now().Unix()
	if action.ExpiresAt <= now {
		assistantJSONError(c, http.StatusGone, "action_expired", "This action expired")
		return
	}
	sum := sha256.Sum256([]byte(body.Nonce))
	if subtle.ConstantTimeCompare([]byte(action.NonceHash), []byte(hex.EncodeToString(sum[:]))) != 1 {
		assistantJSONError(c, http.StatusForbidden, "action_forbidden", "Confirmation information does not match")
		return
	}

	claimed, err := model.ClaimAssistantPendingAction(action.Id, identity.UserID, time.Now().Unix())
	if err != nil {
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Action failed, please retry")
		return
	}
	if !claimed {
		assistantJSONError(c, http.StatusConflict, "action_already_used", "This action has been processed")
		return
	}

	if action.Kind != model.AssistantActionKindCreateAPIKey {
		_ = model.FinishAssistantPendingAction(action.Id, model.AssistantActionStatusFailed)
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Unsupported action")
		return
	}
	payload, err := assistant.ParseCreateKeyPayload(action.Payload)
	if err != nil {
		_ = model.FinishAssistantPendingAction(action.Id, model.AssistantActionStatusFailed)
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Action failed, please retry")
		return
	}

	userCache, cacheErr := model.GetUserCache(identity.UserID)
	if cacheErr != nil || userCache == nil || userCache.Status != common.UserStatusEnabled {
		_ = model.FinishAssistantPendingAction(action.Id, model.AssistantActionStatusFailed)
		assistantJSONError(c, http.StatusForbidden, "account_unavailable", "This account is unavailable")
		return
	}

	expiredTime := int64(-1)
	if payload.ExpiredDays != nil {
		expiredTime = time.Now().Add(time.Duration(*payload.ExpiredDays) * 24 * time.Hour).Unix()
	}
	token, plainKey, createErr := createTokenForAssistant(identity.UserID, payload.Name, expiredTime)
	if createErr != nil {
		_ = model.FinishAssistantPendingAction(action.Id, model.AssistantActionStatusFailed)
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", createErr.Error())
		return
	}
	_ = model.FinishAssistantPendingAction(action.Id, model.AssistantActionStatusDone)
	model.RecordAuditLog(c, model.AuditLog{
		UserId: identity.UserID, Username: userCache.Username, ActorRole: userCache.Role,
		Category: model.AuditCategorySecurity, Action: "assistant.create_api_key",
		Content: "API token creation by assistant", Success: true, Status: http.StatusOK,
		Other: model.AuditOther{Op: &model.AuditOperation{Action: "assistant.create_api_key", Params: model.AuditFields{
			"action_id": action.Id, "token_id": token.Id,
		}}},
	})

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"data": gin.H{
			"token_id":     token.Id,
			"name":         token.Name,
			"key":          "sk-" + plainKey,
			"created_time": token.CreatedTime,
			"expired_time": token.ExpiredTime,
		},
	})
}

func AssistantCancelAction(c *gin.Context) {
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		assistantJSONError(c, http.StatusUnauthorized, "login_required", "Sign in to chat")
		return
	}
	action, err := model.GetAssistantPendingAction(c.Param("id"), identity.UserID)
	if err != nil {
		if model.IsAssistantActionNotFound(err) {
			assistantJSONError(c, http.StatusNotFound, "action_not_found", "This action was not found")
		} else {
			assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Action failed, please retry")
		}
		return
	}
	if action.Status == model.AssistantActionStatusExpired || (action.Status == model.AssistantActionStatusPending && action.ExpiresAt <= time.Now().Unix()) {
		assistantJSONError(c, http.StatusGone, "action_expired", "This action expired")
		return
	}
	cancelled, err := model.CancelAssistantPendingAction(c.Param("id"), identity.UserID)
	if err != nil {
		assistantJSONError(c, http.StatusInternalServerError, "action_failed", "Action failed, please retry")
		return
	}
	if !cancelled {
		assistantJSONError(c, http.StatusConflict, "action_already_used", "This action has been processed")
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true})
}

// createTokenForAssistant mirrors the constraints enforced by AddToken, but
// keeps the assistant path independent from the audit-aware HTTP handler.
func createTokenForAssistant(userID int, name string, expiredTime int64) (*model.Token, string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, "", common.NewMessage("Key name must not be empty")
	}
	if len([]rune(name)) > 50 {
		return nil, "", common.NewMessage("Key name must not exceed 50 characters")
	}
	count, err := model.CountUserTokens(userID)
	if err != nil {
		return nil, "", common.NewMessage("Failed to create key, please retry")
	}
	if int(count) >= operation_setting.GetMaxUserTokens() {
		return nil, "", common.NewMessage("Key limit reached, please remove unused keys")
	}
	key, err := common.GenerateKey()
	if err != nil {
		return nil, "", common.NewMessage("Failed to create key, please retry")
	}
	now := common.GetTimestamp()
	token := &model.Token{
		UserId:             userID,
		Name:               name,
		Key:                key,
		CreatedTime:        now,
		AccessedTime:       now,
		ExpiredTime:        expiredTime,
		RemainQuota:        0,
		UnlimitedQuota:     true,
		ModelLimitsEnabled: false,
		Group:              "",
		CrossGroupRetry:    false,
	}
	token.AllowUserQuotaQuery = true
	if err := model.InsertAssistantToken(token); err != nil {
		return nil, "", common.NewMessage("Failed to create key, please retry")
	}
	return token, key, nil
}

func assistantBaseURL(c *gin.Context) string {
	if strings.TrimSpace(system_setting.ServerAddress) != "" {
		return strings.TrimRight(system_setting.ServerAddress, "/")
	}
	scheme := "http"
	if c.Request.TLS != nil || strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	return scheme + "://" + c.Request.Host
}

func assistantJSONError(c *gin.Context, status int, code, message string) {
	webMessage := common.NewMessage(message)
	fields := webMessage.Fields()
	fields["success"] = false
	fields["code"] = code
	fields["message"] = webMessage.Error()
	c.JSON(status, fields)
}
