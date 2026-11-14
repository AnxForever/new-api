package assistant

import (
	"context"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCallExampleUsesModelEndpoint(t *testing.T) {
	for _, test := range []struct {
		model string
		image bool
	}{
		{"gpt-image-2", true},
		{"gpt-image-2-2k", true},
		{"gpt-image-2.6-sunburst", true},
		{"provider/GPT-IMAGE-2", true},
		{"gpt-4o", false},
		{"gemini-3.1-flash-image-preview", false},
	} {
		for _, language := range []string{"curl", "python", "node"} {
			t.Run(test.model+"/"+language, func(t *testing.T) {
				raw, err := common.Marshal(map[string]string{"model": test.model, "language": language})
				require.NoError(t, err)
				result, err := executeCallExample(context.Background(), toolEnv{BaseURL: "https://support.example.invalid/site///"}, raw)
				require.NoError(t, err)
				content, ok := result.ModelContent.(map[string]any)
				require.True(t, ok)
				assert.Equal(t, true, content["ok"])
				data, ok := content["data"].(map[string]any)
				require.True(t, ok)
				code, ok := data["code"].(string)
				require.True(t, ok)
				assert.Equal(t, test.model, data["model"])
				assert.Equal(t, language, data["language"])
				assert.Equal(t, "https://support.example.invalid/site", data["base_url"])
				assert.Contains(t, code, "sk-YOUR-KEY")
				if test.image {
					assert.Equal(t, "https://support.example.invalid/site/v1/images/generations", data["endpoint"])
					assert.Contains(t, code, "prompt")
					assert.NotContains(t, code, "messages")
					assert.NotContains(t, code, "chat.completions")
					assert.NotContains(t, code, "/chat/completions")
					assert.NotContains(t, code, "response_format", "use the image endpoint's default instead of forwarding a chat-only format")
					switch language {
					case "curl":
						_, encoded, found := strings.Cut(code, "-d '")
						require.True(t, found)
						var body map[string]any
						require.NoError(t, common.Unmarshal([]byte(strings.TrimSuffix(encoded, "'")), &body))
						assert.Equal(t, test.model, body["model"])
						assert.Equal(t, float64(1), body["n"])
						assert.NotEmpty(t, body["prompt"])
					case "python":
						assert.Contains(t, code, "client.images.generate(")
						assert.Contains(t, code, "n=1,")
						assert.Contains(t, code, "resp.data[0].url or resp.data[0].b64_json")
					case "node":
						assert.Contains(t, code, "client.images.generate({")
						assert.Contains(t, code, "n: 1,")
						assert.Contains(t, code, "resp.data[0].url ?? resp.data[0].b64_json")
					}
				} else {
					assert.Equal(t, "https://support.example.invalid/site/v1/chat/completions", data["endpoint"])
					assert.Contains(t, code, "messages")
					assert.NotContains(t, code, "images.generate")
				}
			})
		}
	}
}

func TestImageCallExampleDefaultLanguageAndShellQuoting(t *testing.T) {
	modelName := "gpt-image-2-team's"
	raw, err := common.Marshal(map[string]string{"model": modelName})
	require.NoError(t, err)
	result, err := executeCallExample(context.Background(), toolEnv{}, raw)
	require.NoError(t, err)
	content, ok := result.ModelContent.(map[string]any)
	require.True(t, ok)
	data, ok := content["data"].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "curl", data["language"])
	assert.Equal(t, "https://your-site.example/v1/images/generations", data["endpoint"])
	assert.Contains(t, data["code"], "gpt-image-2-team'\"'\"'s")
}

func TestImageEditCallExampleIncludesInputImage(t *testing.T) {
	for _, test := range []struct{ model, language string }{
		{"qwen-image-edit", "curl"},
		{"qwen-image-edit-plus-2025-12-15", "python"},
		{"provider/QWEN-IMAGE-EDIT-MAX", "node"},
		{"wan2.6-image", "curl"},
	} {
		t.Run(test.model+"/"+test.language, func(t *testing.T) {
			raw, err := common.Marshal(map[string]string{"model": test.model, "language": test.language})
			require.NoError(t, err)
			result, err := executeCallExample(context.Background(), toolEnv{BaseURL: "https://support.example.invalid"}, raw)
			require.NoError(t, err)
			content, ok := result.ModelContent.(map[string]any)
			require.True(t, ok)
			data, ok := content["data"].(map[string]any)
			require.True(t, ok)
			code, ok := data["code"].(string)
			require.True(t, ok)
			assert.Equal(t, "https://support.example.invalid/v1/images/edits", data["endpoint"])
			assert.Contains(t, code, test.model)
			assert.Contains(t, code, "sk-YOUR-KEY")
			assert.Contains(t, code, "input.png")
			assert.Contains(t, data["note"], "需要输入图片")
			assert.NotContains(t, code, "images.generate")
			assert.NotContains(t, code, "/images/generations")
			assert.NotContains(t, code, "chat.completions")
			switch test.language {
			case "curl":
				assert.Contains(t, code, "-F 'image=@input.png'")
				assert.Contains(t, code, "--form-string 'model="+test.model+"'")
				assert.Contains(t, code, "--form-string 'n=1'")
				assert.NotContains(t, code, "Content-Type: application/json", "curl must select a multipart boundary for the uploaded image")
			case "python":
				assert.Contains(t, code, `with open("input.png", "rb") as image:`)
				assert.Contains(t, code, "client.images.edit(")
				assert.Contains(t, code, "image=image,")
			case "node":
				assert.Contains(t, code, `import { createReadStream } from "node:fs"`)
				assert.Contains(t, code, "client.images.edit({")
				assert.Contains(t, code, `image: createReadStream("input.png"),`)
			}
		})
	}
}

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
