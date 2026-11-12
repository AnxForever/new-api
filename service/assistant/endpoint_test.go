package assistant

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestPublicSpeechEndpointUsesWebsiteBase(t *testing.T) {
	for _, test := range []struct{ base, want string }{
		{"https://support.example.invalid", "https://support.example.invalid/v1/audio/speech"},
		{"https://support.example.invalid///", "https://support.example.invalid/v1/audio/speech"},
		{"https://support.example.invalid/public/site/", "https://support.example.invalid/public/site/v1/audio/speech"},
		{"https://support.example.invalid/public%20site/", "https://support.example.invalid/public%20site/v1/audio/speech"},
		{"https://support.example.invalid/docs/50%25", "https://support.example.invalid/docs/50%25/v1/audio/speech"},
		{"http://127.0.0.1:3000/prefix", "http://127.0.0.1:3000/prefix/v1/audio/speech"},
		{"http://[::1]:3000", "http://[::1]:3000/v1/audio/speech"},
	} {
		t.Run(test.base, func(t *testing.T) { assert.Equal(t, test.want, publicSpeechEndpoint(test.base)) })
	}
}

func TestPublicSpeechEndpointRejectsUnsafeBase(t *testing.T) {
	for _, base := range []string{
		"", "ftp://support.example.invalid", "https:///prefix", "https:support.example.invalid", "https://",
		"https://user:password@support.example.invalid", "https://support.example.invalid?key=value", "https://support.example.invalid?",
		"https://support.example.invalid#part", "https://support.example.invalid#", "https://support.example.invalid/with space",
		"https://support.example.invalid/\\escape", "https://support.example.invalid/`escape", "https://support.example.invalid/<escape>",
		"https://support.example.invalid/\nescape", "https://support.example.invalid/%5cescape", "https://support.example.invalid/%60escape",
		"https://support.example.invalid/%3cescape%3e", "https://support.example.invalid/%0aescape", "https://support.example.invalid/%ff",
		"https://support.example.invalid/%ZZ", "https://support.example.invalid/" + strings.Repeat("x/", 1025),
		"https://support.example.invalid/sk-" + strings.Repeat("S", 48),
		"https://" + strings.Repeat("S", 48) + ".example.invalid",
		"https://support.example.invalid/%73%6b%2d" + strings.Repeat("S", 48),
		"https://support.example.invalid/%2573%256b%252d" + strings.Repeat("%2561", 48),
		"https://support.example.invalid/%25ZZ/%2573%256b%252d" + strings.Repeat("%2561", 48),
	} {
		assert.Empty(t, publicSpeechEndpoint(base), "an unsafe base must not become a copyable endpoint")
	}
}

func TestFinalizeSpeechSetupRepairsPartialTechnicalValue(t *testing.T) {
	endpoint := publicSpeechEndpoint("https://support.example.invalid/site")
	partial := "完整 Endpoint 是 `/v1/audio/speech`。"
	assert.Equal(t, "完整 Endpoint 是 `"+endpoint+"`。", finalizeSpeechSetup(partial, endpoint))
	complete := "Endpoint: `" + endpoint + "`"
	assert.Equal(t, complete, finalizeSpeechSetup(complete, endpoint))
	placeholder := "Endpoint: https://YOUR-SITE.example.invalid/v1/audio/speech"
	patched := finalizeSpeechSetup(placeholder, endpoint)
	assert.Contains(t, patched, "`Endpoint`\n```text\n"+endpoint+"\n```")
	assert.Equal(t, patched, finalizeSpeechSetup(patched, endpoint), "postprocessing must not append a duplicate authoritative field")
	assert.Equal(t, partial, finalizeSpeechSetup(partial, ""))
	assert.Equal(t, "ordinary text", finalizeSpeechSetup("ordinary text", ""))
	assert.Contains(t, finalizeSpeechSetup("路径 /v1/audio/speech 不是完整地址。", endpoint), "路径 /v1/audio/speech 不是完整地址。")
	assert.Contains(t, finalizeSpeechSetup("``/v1/audio/speech``", endpoint), "``/v1/audio/speech``", "only the exact single-backtick inline value is replaced")
}
