package assistant

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	MaxTicketQuestionRunes   = 2000
	MaxTicketAnswerRunes     = 4000
	MaxTicketResolutionRunes = 4000
	MaxSupportImages         = 3
	MaxSupportImageBytes     = 5 << 20
	MaxSupportBodyBytes      = 16 << 20
)

// Support text is user-authored and may contain a key the user copied by
// mistake. Redact the same credential shapes the browser helper removes, then
// bound the length so a ticket cannot grow unbounded through follow-ups.
var (
	supportAPIKeyPattern    = regexp.MustCompile(`sk-[A-Za-z0-9_-]{16,}`)
	supportBearerPattern    = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._-]{12,}`)
	supportLongTokenPattern = regexp.MustCompile(`[A-Za-z0-9_-]{48,}`)
)

func SanitizeSupportText(raw string, maxRunes int) string {
	text := strings.TrimSpace(raw)
	text = supportAPIKeyPattern.ReplaceAllString(text, "[redacted]")
	text = supportBearerPattern.ReplaceAllString(text, "Bearer [redacted]")
	text = supportLongTokenPattern.ReplaceAllString(text, "[redacted]")
	text = maskContactInfo(text)
	text = strings.TrimSpace(text)
	if maxRunes <= 0 || utf8.RuneCountInString(text) <= maxRunes {
		return text
	}
	runes := []rune(text)
	return strings.TrimSpace(string(runes[:maxRunes]))
}

// SupportImageExt maps the detected content type to the extension this server
// assigns. The client filename and extension are never trusted.
func SupportImageExt(contentType string) (string, bool) {
	switch strings.TrimSpace(strings.ToLower(contentType)) {
	case "image/png":
		return "png", true
	case "image/jpeg":
		return "jpg", true
	case "image/webp":
		return "webp", true
	default:
		return "", false
	}
}
