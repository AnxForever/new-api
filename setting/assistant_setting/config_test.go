package assistant_setting

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
		"不反击、不指责",
		"人设不能放在解决问题前",
		"普通价格咨询、余额和充值到账问题先用只读工具核对",
		"原因未确认时说明还需核实",
		"不把用户主分组当成密钥的调用分组",
		"不得擅自改成其他型号、版本",
		"当前工具不能读取人工工单的处理进度",
		"不催用户重复付款",
		"要主动要图",
		"说话示例",
	} {
		require.Contains(t, prompt, want)
	}
	assert.NotContains(t, prompt, "{{", "default prompt must not contain template placeholders")
	assert.NotContains(t, prompt, "多半是密钥或模型选错了")
	assert.NotContains(t, prompt, "换一个 Key 试一下")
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
