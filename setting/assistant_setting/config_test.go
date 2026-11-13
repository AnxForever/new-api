package assistant_setting

import (
	"strings"
	"testing"
)

// The assistant has a named, adult-male persona so it reads like a person
// rather than a template. The persona is style only: every safety and support
// rule must survive alongside it.
func TestDefaultSystemPromptKeepsPersonaAndRules(t *testing.T) {
	prompt := DefaultSystemPrompt()
	for _, want := range []string{
		"阿川",
		"二十多岁的成年男性",
		"不端客服腔",
		"不做恋爱或亲密向角色扮演",
		"只处理当前登录用户自己的数据",
		"绝不透露未公开的供应商标识",
		"绝不向用户索要 API Key",
		"本站用户大多是零基础",
		"常见报错怎么接",
		"先按用户说的那个错误码给步骤",
		"429",
		"别每两秒重试一次",
		"说话示例",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("default prompt lost %q", want)
		}
	}
	if strings.Contains(prompt, "{{") {
		t.Fatal("default prompt must not contain template placeholders")
	}
}

// An empty configured prompt means "use the built-in one"; that is the path the
// live site takes, so the persona has to be inside the default.
func TestNormalizedFallsBackToTheDefaultPrompt(t *testing.T) {
	setting := AssistantSetting{}.Normalized()
	if setting.SystemPrompt != DefaultSystemPrompt() {
		t.Fatal("empty SystemPrompt must normalize to DefaultSystemPrompt")
	}
}

// The site does not cap questions per user, so an unset daily limit must mean
// "unlimited" rather than "disabled".
func TestDefaultDailyLimitIsUnlimited(t *testing.T) {
	setting := AssistantSetting{}.Normalized()
	if setting.DailyLimit != 0 {
		t.Fatalf("default DailyLimit = %d, want 0 (unlimited)", setting.DailyLimit)
	}
}
