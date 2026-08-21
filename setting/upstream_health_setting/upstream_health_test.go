package upstream_health_setting

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// ResolveGroups 决定同步哪些上游分组、以及公开页用什么名字展示它们。别名解析
// 一旦回退错，公开页就会直接印出上游分组名（供应商信息），所以这里逐条钉死。
func TestResolveGroupsParsesAliasesAndFallsBackToLegacyGroup(t *testing.T) {
	cases := []struct {
		name     string
		setting  UpstreamHealthSetting
		expected []GroupBinding
	}{
		{
			name:    "alias pairs keep configured order",
			setting: UpstreamHealthSetting{Groups: "gemini=Gemini,claude=酒馆-claude"},
			expected: []GroupBinding{
				{Upstream: "gemini", Alias: "Gemini"},
				{Upstream: "claude", Alias: "酒馆-claude"},
			},
		},
		{
			name:     "missing alias falls back to the upstream name",
			setting:  UpstreamHealthSetting{Groups: "gemini"},
			expected: []GroupBinding{{Upstream: "gemini", Alias: "gemini"}},
		},
		{
			name:     "empty alias falls back to the upstream name",
			setting:  UpstreamHealthSetting{Groups: "gemini= "},
			expected: []GroupBinding{{Upstream: "gemini", Alias: "gemini"}},
		},
		{
			name:    "surrounding whitespace and blank entries are dropped",
			setting: UpstreamHealthSetting{Groups: " gemini = Gemini ,, claude = Claude "},
			expected: []GroupBinding{
				{Upstream: "gemini", Alias: "Gemini"},
				{Upstream: "claude", Alias: "Claude"},
			},
		},
		{
			name:     "duplicate upstream groups keep the first binding",
			setting:  UpstreamHealthSetting{Groups: "gemini=Gemini,gemini=Second"},
			expected: []GroupBinding{{Upstream: "gemini", Alias: "Gemini"}},
		},
		{
			name:     "legacy single group is used when groups is empty",
			setting:  UpstreamHealthSetting{Group: "gemini"},
			expected: []GroupBinding{{Upstream: "gemini", Alias: "gemini"}},
		},
		{
			name:     "groups takes precedence over the legacy single group",
			setting:  UpstreamHealthSetting{Group: "gemini", Groups: "claude=Claude"},
			expected: []GroupBinding{{Upstream: "claude", Alias: "Claude"}},
		},
		{
			name:     "no configuration yields no bindings",
			setting:  UpstreamHealthSetting{},
			expected: nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.expected, tc.setting.ResolveGroups())
		})
	}
}

// 窗口值直接拼进上游请求 URL，非法值必须收敛到 24h 而不是原样透传。
func TestResolveWindowFallsBackToTwentyFourHours(t *testing.T) {
	cases := map[string]string{
		"6h":     WindowSixHours,
		" 24h ":  WindowTwentyFourHour,
		"":       WindowTwentyFourHour,
		"12h":    WindowTwentyFourHour,
		"1h; rm": WindowTwentyFourHour,
	}
	for window, expected := range cases {
		t.Run(window, func(t *testing.T) {
			setting := UpstreamHealthSetting{Window: window}
			assert.Equal(t, expected, setting.ResolveWindow())
		})
	}
}
