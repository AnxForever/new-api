package assistant

import (
	"regexp"
	"strings"
)

// Contact details are not credentials, but the assistant never needs them and
// support rows are read by operators in a shared console. Keep the shape
// recognizable and mask the identifying part.
var (
	idCardPattern = regexp.MustCompile(`\b\d{17}[\dXx]\b`)
	phonePattern  = regexp.MustCompile(`\b1[3-9]\d{9}\b`)
	emailPattern  = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
)

func maskContactInfo(text string) string {
	text = idCardPattern.ReplaceAllString(text, "[ID]")
	text = phonePattern.ReplaceAllStringFunc(text, func(value string) string {
		return value[:3] + "****" + value[7:]
	})
	return emailPattern.ReplaceAllStringFunc(text, func(value string) string {
		at := strings.LastIndex(value, "@")
		if at <= 0 {
			return value
		}
		local := []rune(value[:at])
		if len(local) > 2 {
			local = local[:2]
		}
		return string(local) + "***" + value[at:]
	})
}
