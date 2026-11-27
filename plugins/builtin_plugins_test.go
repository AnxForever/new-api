package plugins

import (
	"io/fs"
	"maps"
	"slices"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var expectedKeys = []string{"alibaba", "doubao", "google", "hailuo", "jimeng", "kling", "sora", "sunoapi", "vertex-ai", "vibi", "vidu", "xai"}

// The built-in request processing plugins and the stage hooks each exports.
var requestPluginHooks = map[string][]string{
	"auto-reasoning":     {"request"},
	"content-moderation": {"ingress", "reply"},
	"image-compress":     {"outbound"},
	"param-override":     {"outbound"},
	"request-filter":     {"ingress", "egress", "reply"},
	"request-redact":     {"ingress", "egress", "reply"},
}

func TestBuiltInVendorPluginsDeclareNativeRoutesAndLegacyChannelTypes(t *testing.T) {
	generation := jsplugin.DefaultRegistry.Generation()
	require.NotNil(t, generation)

	// Each declared vendor path is also served under /{key} (pinned); a route
	// whose first segment is the key or a proper prefix of it (/ali, /suno)
	// is the plugin's own address and gets no copy.
	const vertexModel = "/projects/:project/locations/:location/publishers/google/models/:model"
	routes := []struct {
		method    string
		path      string
		key       string
		routeType jsplugin.RouteType
		action    string
		renderer  string
		pinned    bool
		ownPrefix bool
	}{
		{"POST", "/v1/videos/text2video", "kling", jsplugin.RouteTypeSubmit, "text_to_video", "taskCreated", false, false},
		{"POST", "/kling/v1/videos/text2video", "kling", jsplugin.RouteTypeSubmit, "text_to_video", "taskCreated", true, false},
		{"POST", "/v1/videos/image2video", "kling", jsplugin.RouteTypeSubmit, "image_to_video", "taskCreated", false, false},
		{"GET", "/v1/videos/text2video/:task_id", "kling", jsplugin.RouteTypeQuery, "", "taskStatus", false, false},
		{"GET", "/kling/v1/videos/image2video/:task_id", "kling", jsplugin.RouteTypeQuery, "", "taskStatus", true, false},
		{"POST", "/api/common/v3/submit_task_v2", "jimeng", jsplugin.RouteTypeSubmit, "", "taskSubmitted", false, false},
		{"POST", "/api/common/v3/get_result_v2", "jimeng", jsplugin.RouteTypeDynamic, "", "taskResult", false, false},
		{"POST", "/jimeng/api/common/v3/submit_task_v2", "jimeng", jsplugin.RouteTypeSubmit, "", "taskSubmitted", true, false},
		{"POST", "/suno/submit/:action", "sunoapi", jsplugin.RouteTypeSubmit, "", "renderSubmit", false, true},
		{"POST", "/suno/fetch", "sunoapi", jsplugin.RouteTypeDynamic, "", "renderTasks", false, true},
		{"GET", "/suno/fetch/:task_id", "sunoapi", jsplugin.RouteTypeQuery, "", "renderTask", false, true},
		{"POST", "/api/v3/contents/generations/tasks", "doubao", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"GET", "/api/v3/contents/generations/tasks/:task_id", "doubao", jsplugin.RouteTypeQuery, "", "taskStatus", false, false},
		{"POST", "/api/v3/images/generations", "doubao", jsplugin.RouteTypeSubmit, "", "imageCreated", false, false},
		{"GET", "/doubao/api/v3/contents/generations/tasks/:task_id", "doubao", jsplugin.RouteTypeQuery, "", "taskStatus", true, false},
		{"POST", "/api/v1/services/aigc/video-generation/video-synthesis", "alibaba", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"POST", "/alibaba/api/v1/services/aigc/video-generation/video-synthesis", "alibaba", jsplugin.RouteTypeSubmit, "", "taskCreated", true, false},
		{"POST", "/ali/api/v1/services/aigc/video-generation/video-synthesis", "alibaba", jsplugin.RouteTypeSubmit, "", "taskCreated", false, true},
		{"GET", "/api/v1/tasks/:task_id", "alibaba", jsplugin.RouteTypeQuery, "", "taskStatus", false, false},
		{"GET", "/ali/api/v1/tasks/:task_id", "alibaba", jsplugin.RouteTypeQuery, "", "taskStatus", false, true},
		{"POST", "/v1/videos/generations", "xai", jsplugin.RouteTypeSubmit, "", "videoCreated", false, false},
		{"POST", "/v1/videos/edits", "xai", jsplugin.RouteTypeSubmit, "", "videoCreated", false, false},
		{"POST", "/v1/videos/extensions", "xai", jsplugin.RouteTypeSubmit, "", "videoCreated", false, false},
		{"GET", "/v1/videos/:request_id", "xai", jsplugin.RouteTypeQuery, "", "videoStatus", false, false},
		{"GET", "/xai/v1/videos/:request_id", "xai", jsplugin.RouteTypeQuery, "", "videoStatus", true, false},
		{"POST", "/v1/video_generation", "hailuo", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"GET", "/v1/query/video_generation", "hailuo", jsplugin.RouteTypeQuery, "", "taskStatus", false, false},
		{"GET", "/hailuo/v1/query/video_generation", "hailuo", jsplugin.RouteTypeQuery, "", "taskStatus", true, false},
		{"GET", "/hailuo/v1/query/video_generation/:task_id", "hailuo", jsplugin.RouteTypeQuery, "", "taskStatus", false, true},
		{"GET", "/v1/files/retrieve", "hailuo", jsplugin.RouteTypeQuery, "", "fileRetrieve", false, false},
		{"GET", "/hailuo/v1/files/retrieve", "hailuo", jsplugin.RouteTypeQuery, "", "fileRetrieve", true, false},
		{"POST", "/v2/video_generation", "hailuo", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"GET", "/v2/query/video_generation/:task_id", "hailuo", jsplugin.RouteTypeQuery, "", "h3TaskStatus", false, false},
		{"POST", "/ent/v2/text2video", "vidu", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"POST", "/ent/v2/img2video", "vidu", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"POST", "/ent/v2/start-end2video", "vidu", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"POST", "/ent/v2/reference2video", "vidu", jsplugin.RouteTypeSubmit, "", "taskCreated", false, false},
		{"GET", "/ent/v2/tasks/:task_id/creations", "vidu", jsplugin.RouteTypeQuery, "", "taskStatus", false, false},
		{"POST", "/vidu/ent/v2/text2video", "vidu", jsplugin.RouteTypeSubmit, "", "taskCreated", true, false},
		{"POST", "/v1beta/models/:model", "google", jsplugin.RouteTypeSubmit, "", "operation", false, false},
		{"GET", "/v1beta/models/:model/operations/:task_id", "google", jsplugin.RouteTypeQuery, "", "operation", false, false},
		{"POST", "/google/v1beta/models/:model", "google", jsplugin.RouteTypeSubmit, "", "operation", true, false},
		{"POST", "/v1" + vertexModel, "vertex-ai", jsplugin.RouteTypeDynamic, "", "operation", false, false},
		{"POST", "/v1beta1" + vertexModel, "vertex-ai", jsplugin.RouteTypeDynamic, "", "operation", false, false},
		{"POST", "/vertex-ai/v1beta1" + vertexModel, "vertex-ai", jsplugin.RouteTypeDynamic, "", "operation", true, false},
	}
	for _, expected := range routes {
		t.Run(expected.method+" "+expected.path, func(t *testing.T) {
			binding, found := generation.LookupDeclaredRoute(expected.method, expected.path)
			require.True(t, found)
			require.Equal(t, expected.key, binding.Plugin.Meta.Key)
			require.Equal(t, expected.routeType, binding.Route.Type)
			require.Equal(t, expected.action, binding.Route.Action)
			require.Equal(t, expected.renderer, binding.Route.Render)
			assert.Equal(t, expected.pinned, binding.Pinned)
			assert.Equal(t, expected.ownPrefix, binding.OwnPrefix)
		})
	}
	for _, missing := range []struct{ method, path string }{
		{"POST", "/jimeng/"},
		{"POST", "/sunoapi/suno/fetch"},
		{"POST", "/alibaba/ali/api/v1/services/aigc/video-generation/video-synthesis"},
		{"GET", "/v1/query/video_generation/:task_id"},
	} {
		_, found := generation.LookupDeclaredRoute(missing.method, missing.path)
		assert.False(t, found, missing.method+" "+missing.path)
	}
	// MiniMax's v1 query and file retrieval take their ids from the query
	// string.
	for path, param := range map[string]string{"/v1/query/video_generation": "task_id", "/v1/files/retrieve": "file_id"} {
		binding, found := generation.LookupDeclaredRoute("GET", path)
		require.True(t, found, path)
		assert.True(t, binding.Route.TaskIDInQuery(), path)
		assert.Equal(t, param, binding.Route.TaskIDParam, path)
	}

	// The legacy Wan edit route serves both the wan2.5 image-list body and the
	// wanx2.1-imageedit function API, under the /ali prefix and at the
	// DashScope path.
	for _, path := range []string{"/ali/api/v1/services/aigc/image2image/image-synthesis", "/api/v1/services/aigc/image2image/image-synthesis"} {
		imageEdit, found := generation.LookupDeclaredRoute("POST", path)
		require.True(t, found, path)
		assert.Equal(t, "alibaba", imageEdit.Plugin.Meta.Key)
		assert.ElementsMatch(t, []string{"wan2.5-i2i-preview", "wanx2.1-imageedit"}, imageEdit.Route.Models)
	}

	channelTypes := []struct {
		value int
		key   string
	}{
		{1, "sora"},
		{36, "sunoapi"},
		{45, "doubao"},
		{50, "kling"},
		{51, "jimeng"},
		{54, "doubao"},
		{55, "sora"},
		{48, "xai"},
	}
	for _, channelType := range channelTypes {
		plugins := generation.PluginsByChannelType(channelType.value)
		require.Len(t, plugins, 1, channelType.value)
		require.Equal(t, channelType.key, plugins[0].Meta.Key)
	}
}

func TestBuiltInTaskPluginResponsesAndUsageContracts(t *testing.T) {
	generation := jsplugin.DefaultRegistry.Generation()
	require.NotNil(t, generation)

	entries, err := fs.ReadDir(taskPlugins, "tasks")
	require.NoError(t, err)
	actualKeys := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			actualKeys = append(actualKeys, entry.Name())
		}
	}
	// Every other directory holds a request processing plugin, which has no
	// task part.
	allKeys := slices.Concat(expectedKeys, slices.Collect(maps.Keys(requestPluginHooks)))
	slices.Sort(allKeys)
	assert.Equal(t, allKeys, actualKeys)

	for _, key := range expectedKeys {
		t.Run(key, func(t *testing.T) {
			_, found := generation.Get(key)
			require.True(t, found, "factory plugin was excluded from the active generation")

			source, sourceErr := Source(key)
			require.NoError(t, sourceErr)
			registry := jsplugin.NewRegistry()
			plugin, registerErr := registry.RegisterFactory(source, jsplugin.Options{Key: key})
			require.NoError(t, registerErr)
			require.NotEmpty(t, plugin.Meta.UsageSchema)
			for usageKey, schema := range plugin.Meta.UsageSchema {
				assert.NotEmpty(t, schema.Description, usageKey)
			}
			if key == "vibi" {
				assert.Empty(t, plugin.Meta.Protocols, "Vibi uses owner-bound native task routes")
				assert.Equal(t, []string{"vendor"}, plugin.Meta.Upstreams, "Vibi relies on its private adapter, not New API-to-New API relaying")
				for _, hook := range []string{"extractUsage", "extractUsageOnSubmit", "extractUsageOnComplete"} {
					assert.True(t, plugin.Engine.HasExport(hook), hook)
				}
				return
			}

			var responsesClaim jsplugin.ProtocolClaim
			foundResponses := false
			for _, claim := range plugin.Meta.Protocols {
				if claim.Name == "openai_responses" {
					responsesClaim = claim
					foundResponses = true
					break
				}
			}
			require.True(t, foundResponses, "openai_responses claim must be present")
			assert.Equal(t, []string{"stream", "sync", "background"}, responsesClaim.Supports)
			for _, model := range plugin.Meta.Models {
				binding, claimed := registry.Generation().LookupEndpoint("POST", "/v1/responses", model)
				require.True(t, claimed, model)
				assert.Same(t, plugin, binding.Plugin)
			}
			for _, hook := range []string{"decodeRequest", "renderEvents", "renderFinal"} {
				callable, callableErr := plugin.Engine.HasCallablePath(t.Context(), "protocols", "openai_responses", hook)
				require.NoError(t, callableErr)
				assert.True(t, callable, hook)
			}
			for _, hook := range []string{"extractUsage", "extractUsageOnComplete"} {
				assert.True(t, plugin.Engine.HasExport(hook), hook)
			}
		})
	}
}

func TestBuiltInRequestPluginsExportTheirStageHooks(t *testing.T) {
	generation := jsplugin.DefaultRegistry.Generation()
	require.NotNil(t, generation)

	for key, hooks := range requestPluginHooks {
		t.Run(key, func(t *testing.T) {
			plugin, found := generation.Get(key)
			require.True(t, found, "factory plugin was excluded from the active generation")
			assert.Equal(t, hooks, plugin.TransformHooks())
			// A request may skip a failure only of the plugins whose work is
			// an improvement, never of a policy or a configured override.
			assert.Equal(t, key == "auto-reasoning" || key == "image-compress", plugin.Meta.Optional)
			assert.False(t, plugin.Engine.HasExport("buildSubmitRequest"))
			assert.Empty(t, plugin.Meta.Relay)
			assert.NotEmpty(t, plugin.Meta.NameI18n["zh"])
			// An instance saved without config takes the schema defaults.
			_, err := plugin.ValidateConfig(nil)
			require.NoError(t, err)
			// The icon endpoint serves the sidecar logo from this data URI.
			mediaType, data, err := jsplugin.DecodeIconDataURI(IconDataURI(key))
			require.NoError(t, err)
			assert.Equal(t, "image/svg+xml", mediaType)
			assert.NotEmpty(t, data)
		})
	}
}

func TestBuiltInResponsesDecodersEchoChannelMappedAlias(t *testing.T) {
	bodyOverrides := map[string]map[string]any{}
	for _, key := range expectedKeys {
		t.Run(key, func(t *testing.T) {
			if key == "vibi" {
				return
			}
			source, sourceErr := Source(key)
			require.NoError(t, sourceErr)
			registry := jsplugin.NewRegistry()
			plugin, registerErr := registry.RegisterFactory(source, jsplugin.Options{Key: key})
			require.NoError(t, registerErr)
			require.NotEmpty(t, plugin.Meta.Models)

			alias := "alias-under-test"
			upstreamModel := plugin.Meta.Models[0]
			body := map[string]any{"model": alias, "input": "a cat walking on the beach"}
			if override, ok := bodyOverrides[key]; ok {
				body = override
			}
			value, callErr := plugin.Engine.CallPath(t.Context(), "protocols", []string{"openai_responses", "decodeRequest"}, map[string]any{
				"model": alias, "upstreamModel": upstreamModel, "stream": false,
				"body": map[string]any{"kind": "json", "value": body},
			})
			require.NoError(t, callErr)
			encoded, marshalErr := common.Marshal(value)
			require.NoError(t, marshalErr)
			var decoded map[string]any
			require.NoError(t, common.Unmarshal(encoded, &decoded))
			assert.Equal(t, "submit", decoded["kind"])
			assert.Equal(t, alias, decoded["model"])
		})
	}
}

func TestBuiltInVibiNativeTaskAndBillingContract(t *testing.T) {
	source, err := Source("vibi")
	require.NoError(t, err)
	registry := jsplugin.NewRegistry()
	plugin, err := registry.RegisterFactory(source, jsplugin.Options{Key: "vibi"})
	require.NoError(t, err)

	require.Equal(t, []string{
		"vibi-tts-async", "vibi-dialogue", "vibi-stt", "vibi-voice-changer", "vibi-dubbing",
	}, plugin.Meta.Models)
	for _, hook := range []string{
		"decodeTTS", "decodeDialogue", "decodeSTT", "decodeChanger", "decodeDubbing",
		"decodeTTSRetry", "decodeDialogueRetry", "decodeChangerRetry", "decodeDubbingRetry",
		"renderSubmit", "renderQuery",
	} {
		callable, err := plugin.Engine.HasCallablePath(t.Context(), "native", hook)
		require.NoError(t, err)
		assert.True(t, callable, hook)
	}

	ttsIntentValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeTTS"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"provider": "elevenlabs", "model_id": "eleven_multilingual_v2",
			"voice_id": "rv30Fd6w5bnbL0kHzWlr", "language_code": "en", "text": "你好",
			"voice_settings": map[string]any{"stability": 0.5}, "export_transcript": true,
		}},
	})
	require.NoError(t, err)
	encodedIntent, err := common.Marshal(ttsIntentValue)
	require.NoError(t, err)
	var ttsIntent map[string]any
	require.NoError(t, common.Unmarshal(encodedIntent, &ttsIntent))
	requestBody := ttsIntent["requestBody"].(map[string]any)
	assert.EqualValues(t, 3, requestBody["estimated_credits"], "two characters plus transcript surcharge must round up")
	assert.Equal(t, "tts", ttsIntent["action"])
	usage, err := plugin.Engine.Call(t.Context(), "extractUsage", map[string]any{
		"requestBody": requestBody, "usagePurpose": "facts",
	})
	require.NoError(t, err)
	assert.EqualValues(t, 3, usage.(map[string]any)["credits"])

	request, err := plugin.Engine.Call(t.Context(), "buildSubmitRequest", map[string]any{
		"baseUrl": "http://127.0.0.1:8090", "upstream": map[string]any{"kind": "vendor"},
		"action": "tts", "authHeader": "Bearer must-not-be-forwarded", "requestBody": requestBody,
	})
	require.NoError(t, err)
	ttsRequest := request.(map[string]any)
	assert.Equal(t, "http://127.0.0.1:8090/v1/voice-jobs/tts", ttsRequest["url"])
	assert.NotContains(t, ttsRequest["headers"].(map[string]any), "Authorization")
	assert.NotContains(t, ttsRequest["body"].(map[string]any), "model", "plugin billing identity is not a Vibi provider model")
	assert.NotContains(t, ttsRequest["body"].(map[string]any), "estimated_credits")
	multilineTTS := "第一行\r\n第二行\t结束"
	multilineTTSValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeTTS"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"provider": "elevenlabs", "model_id": "eleven_multilingual_v2",
			"voice_id": "rv30Fd6w5bnbL0kHzWlr", "language_code": "zh", "text": multilineTTS,
		}},
	})
	require.NoError(t, err)
	assert.Equal(t, multilineTTS, multilineTTSValue.(map[string]any)["requestBody"].(map[string]any)["text"])

	// ElevenLabs' legacy v2 flash/turbo models are English-only upstream: a
	// requested "zh" must be pinned to "en" instead of failing the job.
	legacyTTSValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeTTS"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"provider": "elevenlabs", "model_id": "eleven_flash_v2",
			"voice_id": "rv30Fd6w5bnbL0kHzWlr", "language_code": "zh", "text": "你好",
		}},
	})
	require.NoError(t, err)
	legacyRequestBody := legacyTTSValue.(map[string]any)["requestBody"].(map[string]any)
	assert.Equal(t, "en", legacyRequestBody["language_code"], "legacy v2 models are English-only")
	multilingualRequestBody := ttsIntent["requestBody"].(map[string]any)
	assert.Equal(t, "en", multilingualRequestBody["language_code"], "language-capable models keep the requested language")

	// Cantonese exists only on the v3/v4 family. The studio lists it for every
	// model, so a flash v2.5 job must be refused before submission instead of
	// reaching the supplier's 400 and staying charged.
	_, err = plugin.Engine.CallPath(t.Context(), "native", []string{"decodeTTS"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"provider": "elevenlabs", "model_id": "eleven_flash_v2_5",
			"voice_id": "rv30Fd6w5bnbL0kHzWlr", "language_code": "yue", "text": "你好",
		}},
	})
	require.ErrorContains(t, err, "粤语")
	cantoneseValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeTTS"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"provider": "elevenlabs", "model_id": "eleven_v3",
			"voice_id": "rv30Fd6w5bnbL0kHzWlr", "language_code": "yue", "text": "你好",
		}},
	})
	require.NoError(t, err)
	assert.Equal(t, "yue", cantoneseValue.(map[string]any)["requestBody"].(map[string]any)["language_code"],
		"the v3/v4 family keeps Cantonese")

	dialogueText := "Alice: 你好\r\n继续\t说\nBob: 再见"
	dialogueValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeDialogue"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"text": dialogueText,
			"speakers": map[string]any{
				"Alice": map[string]any{
					"provider": "elevenlabs", "voice_id": "rv30Fd6w5bnbL0kHzWlr",
					"model_id": "eleven_multilingual_v2", "language_code": "zh",
				},
				"Bob": map[string]any{
					"provider": "minimax", "voice_id": "English_ManWithDeepVoice",
					"model_id": "speech-2.8-hd", "language_code": "Chinese",
				},
			},
		}},
	})
	require.NoError(t, err)
	assert.Equal(t, dialogueText, dialogueValue.(map[string]any)["requestBody"].(map[string]any)["text"])

	emojiRun := strings.Repeat("😀", 39999)
	emojiDialogue := "Alice: " + emojiRun + "\nBob: " + emojiRun
	emojiValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeDialogue"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"text": emojiDialogue,
			"speakers": map[string]any{
				"Alice": map[string]any{
					"provider": "elevenlabs", "voice_id": "rv30Fd6w5bnbL0kHzWlr",
					"model_id": "eleven_flash_v2_5", "language_code": "en",
				},
				"Bob": map[string]any{
					"provider": "elevenlabs", "voice_id": "rv30Fd6w5bnbL0kHzWlr",
					"model_id": "eleven_flash_v2_5", "language_code": "en",
				},
			},
		}},
	})
	require.NoError(t, err)
	assert.Equal(t, emojiDialogue, emojiValue.(map[string]any)["requestBody"].(map[string]any)["text"])

	_, err = plugin.Engine.CallPath(t.Context(), "native", []string{"decodeTTS"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"provider": "elevenlabs", "model_id": "eleven_multilingual_v2",
			"voice_id": "rv30Fd6w5bnbL0kHzWlr\ninjected", "language_code": "en", "text": "hello",
		}},
	})
	require.ErrorContains(t, err, "voice_id")

	_, err = plugin.Engine.CallPath(t.Context(), "native", []string{"decodeDialogue"}, map[string]any{
		"body": map[string]any{"kind": "json", "value": map[string]any{
			"text": "Alice: hello\nBob: hi",
			"speakers": map[string]any{
				"Alice\nInjected": map[string]any{
					"provider": "elevenlabs", "voice_id": "rv30Fd6w5bnbL0kHzWlr",
					"model_id": "eleven_multilingual_v2", "language_code": "en",
				},
				"Bob": map[string]any{
					"provider": "elevenlabs", "voice_id": "rv30Fd6w5bnbL0kHzWlr",
					"model_id": "eleven_multilingual_v2", "language_code": "en",
				},
			},
		}},
	})
	require.ErrorContains(t, err, "speaker name")

	sttContext := map[string]any{
		"requestHeaders": map[string]any{
			"X-NewApi-Vibi-Media-Verified":         "1",
			"X-NewApi-Vibi-File-Bytes":             "1024",
			"X-NewApi-Vibi-Duration-Seconds":       "10",
			"X-NewApi-Vibi-Stt-Credits-Per-Second": "1",
		},
		"body": map[string]any{
			"kind": "multipart",
			"fields": map[string]any{
				"model": []string{"vibi-stt"}, "language_code": []string{"en"},
				"diarize": []string{"true"}, "timestamps_granularity": []string{"word"},
				"additional_formats": []string{"srt", "txt"}, "keyterms": []string{"Vibi", "New API"},
			},
			"files": []map[string]any{{
				"ref": "request_file:file", "field": "file", "filename": "sample.wav",
				"mimeType": "audio/wav", "size": int64(1024),
			}},
		},
	}
	sttIntentValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeSTT"}, sttContext)
	require.NoError(t, err)
	sttIntent := sttIntentValue.(map[string]any)
	sttBody := sttIntent["requestBody"].(map[string]any)
	assert.EqualValues(t, 10, sttBody["estimated_credits"])
	sttFields := sttContext["body"].(map[string]any)["fields"].(map[string]any)
	delete(sttFields, "diarize")
	_, err = plugin.Engine.CallPath(t.Context(), "native", []string{"decodeSTT"}, sttContext)
	require.ErrorContains(t, err, "additional_formats requires diarize=true")
	sttFields["diarize"] = []string{"true"}
	sttFields["timestamps_granularity"] = []string{"none"}
	_, err = plugin.Engine.CallPath(t.Context(), "native", []string{"decodeSTT"}, sttContext)
	require.ErrorContains(t, err, "timestamps_granularity=word or character")
	sttFields["timestamps_granularity"] = []string{"word"}
	for _, unsupportedFormat := range []string{"pdf", "docx"} {
		sttFields["additional_formats"] = []string{unsupportedFormat}
		_, err = plugin.Engine.CallPath(t.Context(), "native", []string{"decodeSTT"}, sttContext)
		require.ErrorContains(t, err, "unsupported additional_formats")
	}
	sttFields["additional_formats"] = []string{"srt", "txt"}
	sttRequestValue, err := plugin.Engine.Call(t.Context(), "buildSubmitRequest", map[string]any{
		"baseUrl": "http://127.0.0.1:8090", "upstream": map[string]any{"kind": "vendor"},
		"action": "stt", "requestBody": sttBody,
	})
	require.NoError(t, err)
	sttRequest := sttRequestValue.(map[string]any)
	require.Equal(t, "multipart", sttRequest["bodyType"])
	parts := sttRequest["parts"].([]any)
	assert.Equal(t, "request_file:file", parts[0].(map[string]any)["fileRef"])
	assert.NotContains(t, sttRequest["url"], "history")

	sttResultValue, err := plugin.Engine.Call(t.Context(), "parseTaskResult",
		map[string]any{
			"action": "stt", "state": map[string]any{"kind": "stt", "estimated_credits": 10},
		},
		map[string]any{
			"status": "completed",
			"result": map[string]any{
				"text": "example transcript",
				"additional_formats": []map[string]any{
					{"file_extension": "srt", "requested_format": "srt", "content": "1\n00:00:00,000 --> 00:00:01,000\nexample\n", "content_type": "str"},
					{"file_extension": "json", "requested_format": "segmented_json", "content": "{}", "content_type": "str"},
				},
			},
		},
	)
	require.NoError(t, err)
	sttResult := sttResultValue.(map[string]any)
	sttData := sttResult["taskData"].(map[string]any)
	assert.Equal(t, []any{"txt", "srt", "segmented_json"}, sttData["artifact_formats"])
	sttArtifactValue, err := plugin.Engine.Call(t.Context(), "listArtifacts", map[string]any{
		"action": "stt", "status": "SUCCESS", "data": sttData,
	})
	require.NoError(t, err)
	sttArtifacts := sttArtifactValue.([]any)
	require.Len(t, sttArtifacts, 3)
	assert.Equal(t, "txt", sttArtifacts[0].(map[string]any)["key"])
	assert.Equal(t, "srt", sttArtifacts[1].(map[string]any)["key"])
	assert.Equal(t, "segmented_json", sttArtifacts[2].(map[string]any)["key"])
	assert.Equal(t, "application/json", sttArtifacts[2].(map[string]any)["mimeType"])

	changerContext := map[string]any{
		"requestHeaders": map[string]any{
			"X-NewApi-Vibi-Media-Verified":   "1",
			"X-NewApi-Vibi-File-Bytes":       "1024",
			"X-NewApi-Vibi-Duration-Seconds": "3",
		},
		"body": map[string]any{
			"kind": "multipart",
			"fields": map[string]any{
				"voice_id": []string{"rv30Fd6w5bnbL0kHzWlr"},
				"model_id": []string{"eleven_multilingual_sts_v2"},
			},
			"files": []map[string]any{{
				"ref": "request_file:audio", "field": "audio", "filename": "sample.wav",
				"mimeType": "audio/wav", "size": int64(1024),
			}},
		},
	}
	changerIntentValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeChanger"}, changerContext)
	require.NoError(t, err)
	changerIntent := changerIntentValue.(map[string]any)
	assert.Equal(t, "changer", changerIntent["action"])
	assert.EqualValues(t, 60, changerIntent["requestBody"].(map[string]any)["estimated_credits"])
	changerContext["body"].(map[string]any)["fields"] = map[string]any{
		"voice_id": []string{"226905123659939"},
	}
	_, err = plugin.Engine.CallPath(t.Context(), "native", []string{"decodeChanger"}, changerContext)
	require.ErrorContains(t, err, "ElevenLabs voice IDs only")

	dialogueRetryValue, err := plugin.Engine.CallPath(t.Context(), "native", []string{"decodeDialogueRetry"}, map[string]any{
		"params": map[string]any{"task_id": "public-task-12345678"},
	})
	require.NoError(t, err)
	dialogueRetry := dialogueRetryValue.(map[string]any)
	assert.Equal(t, "dialogue", dialogueRetry["action"])
	assert.Equal(t, []any{"public-task-12345678"}, dialogueRetry["originTaskIds"])

	dubbingResultValue, err := plugin.Engine.Call(t.Context(), "parseTaskResult",
		map[string]any{
			"action": "dubbing", "taskId": "public-task-12345678", "baseUrl": "http://127.0.0.1:8090",
			"state": map[string]any{"kind": "dubbing", "estimated_credits": 500, "dubbing_adapter_job_id": "adapter-job-12345678"},
		},
		map[string]any{
			"id": "adapter-job-12345678", "status": "processing", "outcome_unknown": true,
			"source_audio_url": "https://supplier.invalid/private-source", "credits_deducted": 500,
		},
	)
	require.NoError(t, err)
	dubbingResult := dubbingResultValue.(map[string]any)
	assert.Equal(t, "IN_PROGRESS", dubbingResult["status"])
	dubbingData := dubbingResult["taskData"].(map[string]any)
	assert.Equal(t, "outcome_unknown", dubbingData["billing_status"])
	assert.NotContains(t, dubbingData, "id")
	assert.NotContains(t, dubbingData, "source_audio_url")
	assert.NotContains(t, dubbingData, "credits_deducted")

	// The dubbing adapter reports credits_deducted null until the supplier
	// settles. That is "not reported yet", not a malformed usage report, so it
	// must not raise a billing anomaly or hide the outcome_unknown status.
	pendingResultValue, err := plugin.Engine.Call(t.Context(), "parseTaskResult",
		map[string]any{
			"action": "dubbing", "taskId": "public-task-12345678", "baseUrl": "http://127.0.0.1:8090",
			"state": map[string]any{"kind": "dubbing", "estimated_credits": 500, "dubbing_adapter_job_id": "adapter-job-12345678"},
		},
		map[string]any{
			"id": "adapter-job-12345678", "status": "processing", "outcome_unknown": true,
			"credits_deducted": nil,
		},
	)
	require.NoError(t, err)
	pendingData := pendingResultValue.(map[string]any)["taskData"].(map[string]any)
	assert.Equal(t, "outcome_unknown", pendingData["billing_status"])
	assert.NotContains(t, pendingResultValue.(map[string]any)["state"].(map[string]any), "billing_anomaly")

	artifactValue, err := plugin.Engine.Call(t.Context(), "listArtifacts", map[string]any{
		"action": "dubbing", "status": "SUCCESS",
		"data": map[string]any{"kind": "dubbing", "audio_present": true, "srt_present": true},
	})
	require.NoError(t, err)
	artifacts := artifactValue.([]any)
	require.Len(t, artifacts, 2)
	assert.Equal(t, "audio", artifacts[0].(map[string]any)["key"])
	assert.Equal(t, "srt", artifacts[1].(map[string]any)["key"])

	contentValue, err := plugin.Engine.Call(t.Context(), "buildContentRequest", map[string]any{
		"action": "dubbing", "baseUrl": "http://127.0.0.1:8090", "artifactKey": "audio",
		"upstreamTaskId": "supplier-task-12345678",
		"state":          map[string]any{"dubbing_adapter_job_id": "adapter-job-12345678"},
	})
	require.NoError(t, err)
	contentRequest := contentValue.(map[string]any)
	assert.Equal(t, "http://127.0.0.1:8090/v1/voice-jobs/dubbing/adapter-job-12345678/audio", contentRequest["url"])
}

func TestBuiltInPluginsAddressNewAPIUpstreamOnNativeRoutes(t *testing.T) {
	generation := jsplugin.DefaultRegistry.Generation()
	require.NotNil(t, generation)

	const base = "https://upstream.example"
	cases := []struct {
		key                string
		driver             map[string]any
		vendorKey          string
		vendorAuthPrefix   string
		vendorSubmit       string
		gatewaySubmit      string
		vendorQuery        string
		gatewayQuery       string
		content            string
		legacyKeyHeuristic bool
	}{
		{
			key:              "doubao",
			driver:           map[string]any{"action": "text_to_video", "model": "doubao-seedance-1-0-pro-250528", "upstreamModel": "doubao-seedance-1-0-pro-250528", "requestBody": map[string]any{"model": "doubao-seedance-1-0-pro-250528", "prompt": "a cat"}},
			vendorKey:        "vendor-key",
			vendorAuthPrefix: "Bearer vendor-key",
			vendorSubmit:     "/api/v3/contents/generations/tasks",
			gatewaySubmit:    "/doubao/api/v3/contents/generations/tasks",
			vendorQuery:      "/api/v3/contents/generations/tasks/tid",
			gatewayQuery:     "/doubao/api/v3/contents/generations/tasks/tid",
		},
		{
			key:              "alibaba",
			driver:           map[string]any{"action": "text_to_video", "model": "wan2.2-t2v-plus", "upstreamModel": "wan2.2-t2v-plus", "requestBody": map[string]any{"model": "wan2.2-t2v-plus", "prompt": "a cat"}},
			vendorKey:        "vendor-key",
			vendorAuthPrefix: "Bearer vendor-key",
			vendorSubmit:     "/api/v1/services/aigc/video-generation/video-synthesis",
			gatewaySubmit:    "/ali/api/v1/services/aigc/video-generation/video-synthesis",
			vendorQuery:      "/api/v1/tasks/tid",
			gatewayQuery:     "/ali/api/v1/tasks/tid",
		},
		{
			key:                "kling",
			driver:             map[string]any{"action": "text_to_video", "model": "kling-v1", "upstreamModel": "kling-v1", "requestBody": map[string]any{"prompt": "a cat"}},
			vendorKey:          "ak|sk",
			vendorAuthPrefix:   "Bearer ey",
			vendorSubmit:       "/v1/videos/text2video",
			gatewaySubmit:      "/kling/v1/videos/text2video",
			vendorQuery:        "/v1/videos/text2video/tid",
			gatewayQuery:       "/kling/v1/videos/text2video/tid",
			legacyKeyHeuristic: true,
		},
		{
			key:                "jimeng",
			driver:             map[string]any{"action": "text_to_video", "model": "jimeng_vgfm_t2v_l20", "upstreamModel": "jimeng_vgfm_t2v_l20", "requestBody": map[string]any{"prompt": "a cat"}},
			vendorKey:          "ak|sk",
			vendorAuthPrefix:   "HMAC-SHA256",
			vendorSubmit:       "/?Action=CVSync2AsyncSubmitTask&Version=2022-08-31",
			gatewaySubmit:      "/jimeng/api/common/v3/submit_task_v2",
			vendorQuery:        "/?Action=CVSync2AsyncGetResult&Version=2022-08-31",
			gatewayQuery:       "/jimeng/api/common/v3/get_result_v2",
			legacyKeyHeuristic: true,
		},
		{
			key:              "sunoapi",
			driver:           map[string]any{"action": "MUSIC", "model": "suno_music", "upstreamModel": "suno_music", "requestBody": map[string]any{"prompt": "a song"}},
			vendorKey:        "vendor-key",
			vendorAuthPrefix: "Bearer vendor-key",
			vendorSubmit:     "/suno/submit/MUSIC",
			gatewaySubmit:    "/suno/submit/MUSIC",
			vendorQuery:      "/suno/fetch",
			gatewayQuery:     "/suno/fetch",
		},
		{
			key:              "sora",
			driver:           map[string]any{"action": "text_to_video", "model": "sora-2", "upstreamModel": "sora-2", "requestBody": map[string]any{"prompt": "a cat"}},
			vendorKey:        "vendor-key",
			vendorAuthPrefix: "Bearer vendor-key",
			vendorSubmit:     "/v1/videos",
			gatewaySubmit:    "/v1/videos",
			vendorQuery:      "/v1/videos/tid",
			gatewayQuery:     "/v1/videos/tid",
			content:          "/v1/videos/tid/content",
		},
		{
			key:              "xai",
			driver:           map[string]any{"action": "text_to_video", "model": "grok-imagine-video", "upstreamModel": "grok-imagine-video", "requestBody": map[string]any{"model": "grok-imagine-video", "prompt": "a cat"}},
			vendorKey:        "vendor-key",
			vendorAuthPrefix: "Bearer vendor-key",
			vendorSubmit:     "/v1/videos/generations",
			gatewaySubmit:    "/xai/v1/videos/generations",
			vendorQuery:      "/v1/videos/tid",
			gatewayQuery:     "/xai/v1/videos/tid",
		},
		{
			key:              "hailuo",
			driver:           map[string]any{"action": "text_to_video", "model": "MiniMax-Hailuo-2.3", "upstreamModel": "MiniMax-Hailuo-2.3", "requestBody": map[string]any{"model": "MiniMax-Hailuo-2.3", "prompt": "a cat"}},
			vendorKey:        "vendor-key",
			vendorAuthPrefix: "Bearer vendor-key",
			vendorSubmit:     "/v1/video_generation",
			gatewaySubmit:    "/hailuo/v1/video_generation",
			vendorQuery:      "/v1/query/video_generation?task_id=tid",
			gatewayQuery:     "/hailuo/v1/query/video_generation/tid",
		},
		{
			key:              "vidu",
			driver:           map[string]any{"action": "text_to_video", "model": "viduq2", "upstreamModel": "viduq2", "requestBody": map[string]any{"model": "viduq2", "prompt": "a cat"}},
			vendorKey:        "vendor-key",
			vendorAuthPrefix: "Token vendor-key",
			vendorSubmit:     "/ent/v2/text2video",
			gatewaySubmit:    "/vidu/ent/v2/text2video",
			vendorQuery:      "/ent/v2/tasks/tid/creations",
			gatewayQuery:     "/vidu/ent/v2/tasks/tid/creations",
		},
	}
	variants := []struct {
		name      string
		upstream  map[string]any
		gateway   bool
		legacyKey bool
	}{
		{"vendor signal", map[string]any{"kind": "vendor"}, false, false},
		{"no signal from an older host", nil, false, false},
		{"new_api signal", map[string]any{"kind": "new_api"}, true, false},
		{"legacy sk- key without a signal", nil, true, true},
	}
	for _, tc := range cases {
		t.Run(tc.key, func(t *testing.T) {
			plugin, found := generation.Get(tc.key)
			require.True(t, found)
			require.True(t, plugin.Meta.SupportsUpstream(jsplugin.UpstreamKindNewAPI), "%s must declare new_api to be bindable to a New API channel", tc.key)
			call := func(hook string, args ...any) map[string]any {
				value, err := plugin.Engine.Call(t.Context(), hook, args...)
				require.NoError(t, err, hook)
				encoded, err := common.Marshal(value)
				require.NoError(t, err)
				var descriptor map[string]any
				require.NoError(t, common.Unmarshal(encoded, &descriptor))
				return descriptor
			}
			for _, variant := range variants {
				if variant.legacyKey && !tc.legacyKeyHeuristic {
					continue
				}
				t.Run(variant.name, func(t *testing.T) {
					apiKey := tc.vendorKey
					if variant.legacyKey {
						apiKey = "sk-legacy"
					} else if variant.gateway {
						apiKey = "sk-gateway"
					}
					authHeader := apiKey
					if variant.gateway && !variant.legacyKey {
						authHeader = "Bearer " + apiKey
					}
					ctx := map[string]any{"baseUrl": base, "apiKey": apiKey, "authHeader": authHeader, "publicTaskId": "task_pub", "requestHeaders": map[string]any{}, "files": []any{}}
					for key, value := range tc.driver {
						ctx[key] = value
					}
					if variant.upstream != nil {
						ctx["upstream"] = variant.upstream
					}
					wantSubmit, wantQuery := tc.vendorSubmit, tc.vendorQuery
					if variant.gateway {
						wantSubmit, wantQuery = tc.gatewaySubmit, tc.gatewayQuery
					}

					submit := call("buildSubmitRequest", ctx)
					assert.Equal(t, base+wantSubmit, submit["url"])
					headers, _ := submit["headers"].(map[string]any)
					authorization, _ := headers["Authorization"].(string)
					if variant.gateway {
						assert.Equal(t, "Bearer "+apiKey, authorization, "a gateway receives its own token as a Bearer header")
					} else {
						assert.True(t, strings.HasPrefix(authorization, tc.vendorAuthPrefix), "vendor Authorization %q", authorization)
					}

					queryCtx := map[string]any{"taskId": "tid", "publicTaskId": "task_pub", "action": tc.driver["action"], "model": tc.driver["model"], "upstreamModel": tc.driver["upstreamModel"], "baseUrl": base, "apiKey": apiKey, "authHeader": authHeader, "data": nil, "state": nil}
					if variant.upstream != nil {
						queryCtx["upstream"] = variant.upstream
					}
					var query map[string]any
					if plugin.Meta.FetchMode == "batch" {
						query = call("buildBatchQueryRequest", queryCtx, []any{queryCtx})
					} else {
						query = call("buildQueryRequest", queryCtx)
					}
					assert.Equal(t, base+wantQuery, query["url"])

					if tc.content == "" {
						return
					}
					contentCtx := map[string]any{"baseUrl": base, "apiKey": apiKey, "authHeader": authHeader, "artifactKey": "video", "upstreamTaskId": "tid", "data": map[string]any{}, "clientRequest": map[string]any{"method": "GET", "headers": map[string]any{}}}
					if variant.upstream != nil {
						contentCtx["upstream"] = variant.upstream
					}
					assert.Equal(t, base+tc.content, call("buildContentRequest", contentCtx)["url"])
				})
			}
		})
	}

	// A gateway's native route streams interleaved output as DashScope does.
	t.Run("alibaba asks for an interleaved image stream", func(t *testing.T) {
		plugin, found := generation.Get("alibaba")
		require.True(t, found)
		for _, variant := range []struct {
			name             string
			upstream         map[string]any
			wantResponseType string
			wantSSEHeader    bool
		}{
			{"vendor", map[string]any{"kind": "vendor"}, "sse", true},
			{"new_api", map[string]any{"kind": "new_api"}, "sse", true},
		} {
			t.Run(variant.name, func(t *testing.T) {
				value, err := plugin.Engine.Call(t.Context(), "buildSubmitRequest", map[string]any{
					"baseUrl": base, "apiKey": "key", "authHeader": "key", "publicTaskId": "task_pub", "upstream": variant.upstream,
					"model": "wan2.6-image", "upstreamModel": "wan2.6-image",
					"requestBody": map[string]any{"model": "wan2.6-image", "prompt": "a cat", "metadata": map[string]any{"upstream_mode": "sync", "parameters": map[string]any{"enable_interleave": true}}},
				})
				require.NoError(t, err)
				encoded, err := common.Marshal(value)
				require.NoError(t, err)
				var descriptor struct {
					URL          string            `json:"url"`
					ResponseType string            `json:"responseType"`
					Headers      map[string]string `json:"headers"`
				}
				require.NoError(t, common.Unmarshal(encoded, &descriptor))
				assert.Equal(t, variant.wantResponseType, descriptor.ResponseType)
				_, hasSSEHeader := descriptor.Headers["X-DashScope-Sse"]
				assert.Equal(t, variant.wantSSEHeader, hasSSEHeader)
			})
		}
	})
}
