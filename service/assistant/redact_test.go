package assistant

import (
	"strings"
	"testing"
)

func TestSanitizeMasksContactDetails(t *testing.T) {
	raw := "联系我 13812345678 / user@example.com，身份证 110101199003071234"
	got := Sanitize(raw)
	for _, forbidden := range []string{"13812345678", "user@example.com", "110101199003071234"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("sanitized text still contains %q: %s", forbidden, got)
		}
	}
	for _, want := range []string{"138****5678", "us***@example.com", "[ID]"} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected %q in %s", want, got)
		}
	}
}

func TestSanitizeKeepsUnrelatedNumbers(t *testing.T) {
	for _, raw := range []string{"size:4096x4096", "order 1234567890", "模型 gpt-4o-mini"} {
		if got := Sanitize(raw); got != raw {
			t.Fatalf("Sanitize(%q) = %q, want unchanged", raw, got)
		}
	}
}

func TestSanitizeSupportTextMasksContactsAndKeys(t *testing.T) {
	got := SanitizeSupportText("手机 13900001111，邮箱 bob@qq.com，key sk-abcdefghijklmnop", 2000)
	for _, forbidden := range []string{"13900001111", "bob@qq.com", "sk-abcdefghijklmnop"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("ticket text still contains %q: %s", forbidden, got)
		}
	}
}
