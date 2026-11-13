package controller

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service/assistant"

	"github.com/gin-gonic/gin"
)

var assistantTranscriptFinishReasons = map[string]bool{
	"stop":             true,
	"error":            true,
	"support_cooldown": true,
	"confirmation":     true,
	"tool_round_limit": true,
}

// ListAssistantTranscripts is the admin-only quality-review feed. It returns
// one page of stored turns together with the user's name and rating. Query
// text never enters logs or audit rows.
func ListAssistantTranscripts(c *gin.Context) {
	filter, ok := parseAssistantTurnFilter(c)
	if !ok {
		return
	}
	pageInfo := common.GetPageQuery(c)
	rows, total, err := model.ListAssistantTurns(filter, pageInfo.GetStartIdx(), pageInfo.GetPageSize())
	if err != nil {
		common.ApiError(c, err)
		return
	}
	pageInfo.SetTotal(int(total))
	pageInfo.SetItems(rows)
	common.ApiSuccess(c, pageInfo)
}

func parseAssistantTurnFilter(c *gin.Context) (model.AssistantTurnFilter, bool) {
	filter := model.AssistantTurnFilter{}
	invalid := func(message string) (model.AssistantTurnFilter, bool) {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, message)
		return model.AssistantTurnFilter{}, false
	}

	if raw := strings.TrimSpace(c.Query("user_id")); raw != "" {
		value, err := strconv.Atoi(raw)
		if err != nil || value < 0 {
			return invalid("Invalid user id")
		}
		filter.UserID = value
	}
	if raw := strings.TrimSpace(c.Query("conversation_id")); raw != "" {
		if !assistant.ValidPublicID(raw) {
			return invalid("Invalid conversation id")
		}
		filter.ConversationID = raw
	}
	if raw := strings.TrimSpace(c.Query("finish_reason")); raw != "" {
		if !assistantTranscriptFinishReasons[raw] {
			return invalid("Invalid finish reason")
		}
		filter.FinishReason = raw
	}
	switch raw := strings.TrimSpace(c.Query("verdict")); raw {
	case "":
	case model.AssistantFeedbackVerdictSolved,
		model.AssistantFeedbackVerdictUnsolved,
		model.AssistantTurnVerdictNone:
		filter.Verdict = raw
	default:
		return invalid("Invalid verdict")
	}
	if raw := strings.TrimSpace(c.Query("keyword")); raw != "" {
		filter.Keyword = truncateAssistantKeyword(raw)
	}

	start, ok := parseAssistantTurnTimestamp(c, "start_timestamp")
	if !ok {
		return model.AssistantTurnFilter{}, false
	}
	end, ok := parseAssistantTurnTimestamp(c, "end_timestamp")
	if !ok {
		return model.AssistantTurnFilter{}, false
	}
	if start > 0 && end > 0 && start > end {
		return invalid("Invalid time range")
	}
	filter.StartTimestamp, filter.EndTimestamp = start, end
	return filter, true
}

func parseAssistantTurnTimestamp(c *gin.Context, key string) (int64, bool) {
	raw := strings.TrimSpace(c.Query(key))
	if raw == "" {
		return 0, true
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < 0 {
		assistantJSONError(c, http.StatusBadRequest, assistant.CodeInvalidRequest, "Invalid time range")
		return 0, false
	}
	return value, true
}

func truncateAssistantKeyword(value string) string {
	runes := []rune(value)
	if len(runes) > assistant.MaxTranscriptKeywordRunes {
		return string(runes[:assistant.MaxTranscriptKeywordRunes])
	}
	return value
}
