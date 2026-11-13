package assistant

import (
	"regexp"
	"strings"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
)

var (
	apiKeyPattern     = regexp.MustCompile(`sk-[A-Za-z0-9_-]{16,}`)
	bearerPattern     = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._\-]{12,}`)
	longSecretPattern = regexp.MustCompile(`[A-Za-z0-9]{48,}`)
)

// Sanitize redacts credential-looking strings and contact details so a pasted
// key or phone number never reaches the model, the upstream provider or the
// logs.
func Sanitize(text string) string {
	text = apiKeyPattern.ReplaceAllString(text, "[REDACTED]")
	text = bearerPattern.ReplaceAllString(text, "[REDACTED]")
	text = longSecretPattern.ReplaceAllString(text, "[REDACTED]")
	return maskContactInfo(text)
}

// BuildMessages converts client history into model messages. Client input can
// never contribute a system or tool message.
func BuildMessages(cfg assistant_setting.AssistantSetting, history []ChatMessage) ([]dto.Message, error) {
	clean := make([]ChatMessage, 0, len(history))
	for _, msg := range history {
		role := strings.ToLower(strings.TrimSpace(msg.Role))
		if role != "user" && role != "assistant" {
			return nil, NewError(CodeInvalidRequest, "unsupported message role")
		}
		content := strings.TrimSpace(msg.Content)
		if content == "" {
			return nil, NewError(CodeInvalidRequest, "empty message")
		}
		content = truncateRunes(Sanitize(content), cfg.MaxInputChars)
		clean = append(clean, ChatMessage{Role: role, Content: content})
	}
	if len(clean) == 0 {
		return nil, NewError(CodeInvalidRequest, "empty conversation")
	}
	if clean[len(clean)-1].Role != "user" {
		return nil, NewError(CodeInvalidRequest, "last message must be from the user")
	}

	// Keep the newest messages within both the count and the character budget.
	limit := cfg.MaxHistoryMessages
	if limit < 1 {
		limit = 1
	}
	start := len(clean) - limit
	if start < 0 {
		start = 0
	}
	clean = clean[start:]

	budget := cfg.MaxInputChars * 4
	total := 0
	cut := len(clean)
	for i := len(clean) - 1; i >= 0; i-- {
		total += len([]rune(clean[i].Content))
		if total > budget && i != len(clean)-1 {
			break
		}
		cut = i
	}
	clean = clean[cut:]
	// A trimmed window may start halfway through a user/assistant exchange.
	// Drop the orphaned reply rather than forging a user role for that text.
	for len(clean) > 0 && clean[0].Role == "assistant" {
		clean = clean[1:]
	}

	messages := make([]dto.Message, 0, len(clean)+1)
	messages = append(messages, dto.Message{Role: "system", Content: assistantSystemPrompt(cfg, "")})
	for _, msg := range clean {
		messages = append(messages, dto.Message{Role: msg.Role, Content: msg.Content})
	}
	return messages, nil
}

func assistantSystemPrompt(cfg assistant_setting.AssistantSetting, knowledge string) string {
	systemPrompt := cfg.SystemPrompt
	if knowledge != "" {
		systemPrompt += knowledgePromptSeparator + knowledge
	}
	if !cfg.AllowWriteActions {
		systemPrompt += "\n\n本轮写操作已关闭：你不能提议或执行创建 API 密钥，也不能声称可以生成客服确认卡。需要创建密钥时，请明确说明当前客服为只读模式，并引导用户前往控制台的 API 密钥页面手动创建。此权限约束优先于自定义客服提示中的创建能力说明。"
	}
	if cfg.SupportEnabled {
		systemPrompt += "\n\n本轮已开启转人工：当用户要求找人工/客服、要反馈问题或建议、遇到充值和订单异常，或你无法解决时，调用 request_human_support 提交问题摘要；已有信息不足时先追问一句关键信息（如订单号、报错原文），不要反复索要。提交后明确告诉用户已转交站长，不要编造处理进度或时限。"
	}
	return systemPrompt
}

// ValidateHistory checks the client payload without keeping the built messages.
func ValidateHistory(cfg assistant_setting.AssistantSetting, history []ChatMessage) error {
	_, err := BuildMessages(cfg, history)
	return err
}

func truncateRunes(value string, limit int) string {
	if limit <= 0 {
		return ""
	}
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit-1]) + "…"
}
