package assistant

import (
	"encoding/base64"
	"regexp"
	"strings"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
)

const (
	// MaxChatImages bounds how many screenshots one turn may carry.
	MaxChatImages = 2
	// MaxChatImageBytes is the decoded size of one screenshot.
	MaxChatImageBytes = 2 << 20
	// MaxChatImagesTotalBytes bounds the decoded size of all screenshots in
	// one request.
	MaxChatImagesTotalBytes = 3 << 20
	// EmptyQuestionWithImage lets a screenshot be sent without typing text.
	EmptyQuestionWithImage = "Please look at the screenshot I attached."
)

var (
	apiKeyPattern     = regexp.MustCompile(`sk-[A-Za-z0-9_-]{16,}`)
	bearerPattern     = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._\-]{12,}`)
	longSecretPattern = regexp.MustCompile(`[A-Za-z0-9]{48,}`)
	chatImagePattern  = regexp.MustCompile(`^data:image/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$`)
)

// sanitizeChatImages validates client-supplied data URLs before they reach the
// model. Decoding is bounded by the encoded length first so a huge payload is
// rejected without allocating a matching buffer.
func sanitizeChatImages(role string, images []string) ([]string, error) {
	if len(images) == 0 {
		return nil, nil
	}
	if role != "user" {
		return nil, NewError(CodeInvalidRequest, "images are only allowed on user messages")
	}
	if len(images) > MaxChatImages {
		return nil, NewError(CodeInvalidRequest, "too many images")
	}
	out := make([]string, 0, len(images))
	total := 0
	for _, raw := range images {
		match := chatImagePattern.FindStringSubmatch(raw)
		if match == nil {
			return nil, NewError(CodeInvalidRequest, "unsupported image format")
		}
		// base64 expands by 4/3; reject oversized input before decoding it.
		if len(match[1]) > (MaxChatImageBytes*4)/3+4 {
			return nil, NewError(CodeInvalidRequest, "image is too large")
		}
		decoded, err := base64.StdEncoding.DecodeString(match[1])
		if err != nil || len(decoded) == 0 {
			return nil, NewError(CodeInvalidRequest, "invalid image data")
		}
		if len(decoded) > MaxChatImageBytes {
			return nil, NewError(CodeInvalidRequest, "image is too large")
		}
		total += len(decoded)
		if total > MaxChatImagesTotalBytes {
			return nil, NewError(CodeInvalidRequest, "images are too large")
		}
		out = append(out, raw)
	}
	return out, nil
}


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
		images, err := sanitizeChatImages(role, msg.Images)
		if err != nil {
			return nil, err
		}
		content := strings.TrimSpace(msg.Content)
		if content == "" {
			if len(images) == 0 {
				return nil, NewError(CodeInvalidRequest, "empty message")
			}
			content = EmptyQuestionWithImage
		}
		content = truncateRunes(Sanitize(content), cfg.MaxInputChars)
		clean = append(clean, ChatMessage{Role: role, Content: content, Images: images})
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

	// Only the newest question keeps its screenshots. Replaying images from
	// earlier turns would multiply the upstream cost without adding context.
	lastUser := -1
	for i := len(clean) - 1; i >= 0; i-- {
		if clean[i].Role == "user" {
			lastUser = i
			break
		}
	}
	for i := range clean {
		if i != lastUser {
			clean[i].Images = nil
		}
	}

	messages := make([]dto.Message, 0, len(clean)+1)
	messages = append(messages, dto.Message{Role: "system", Content: assistantSystemPrompt(cfg, "")})
	for _, msg := range clean {
		if len(msg.Images) == 0 {
			messages = append(messages, dto.Message{Role: msg.Role, Content: msg.Content})
			continue
		}
		parts := make([]any, 0, len(msg.Images)+1)
		parts = append(parts, map[string]any{"type": dto.ContentTypeText, "text": msg.Content})
		for _, image := range msg.Images {
			parts = append(parts, map[string]any{
				"type":      dto.ContentTypeImageURL,
				"image_url": map[string]any{"url": image},
			})
		}
		messages = append(messages, dto.Message{Role: msg.Role, Content: parts})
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
