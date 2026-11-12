package controller

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"io"
	"net/http"
	"strings"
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

const assistantMaxBodyBytes = 256 * 1024

// AssistantChat streams one assistant turn.
func AssistantChat(c *gin.Context) {
	cfg := assistant_setting.GetSetting().Normalized()
	if !cfg.Enabled || cfg.DailyLimit <= 0 {
		assistantJSONError(c, http.StatusForbidden, assistant.CodeDisabled, "AI Assistant is disabled")
		return
	}
	identity, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		assistantJSONError(c, http.StatusUnauthorized, "login_required", "Sign in to chat")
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

	// After a human handoff the assistant answers with a fixed message and does
	// not call the model, so it must not spend the daily budget either. This
	// branch runs before AcquireDaily and returns without touching usage.
	if cfg.SupportEnabled {
		if remaining, active := assistant.SupportCooldownRemaining(c.Request.Context(), userID); active {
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

	emitted := false
	defer func() {
		if !emitted {
			assistant.ReleaseDaily(context.Background(), userID, usage)
		}
	}()
	emit := func(event assistant.Event) error {
		err := writeAssistantEvent(c, event.Type, event.Data)
		if err == nil && (event.Type == assistant.EventDelta || event.Type == assistant.EventConfirmation) {
			emitted = true
		}
		return err
	}
	if err := emit(assistant.Event{Type: assistant.EventMeta, Data: map[string]any{
		"remaining": usage.Limit - usage.Used,
		"limit":     usage.Limit,
		"reset_at":  usage.ResetAt.Unix(),
	}}); err != nil {
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), time.Duration(cfg.RequestTimeoutSeconds)*time.Second)
	defer cancel()

	runner := &assistant.Runner{
		Cfg:     cfg,
		UserID:  userID,
		BaseURL: assistantBaseURL(c),
		Client: &assistantModelClient{
			ginContext: c,
			userID:     userID,
			cfg:        cfg,
		},
		Emit: emit,
	}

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
