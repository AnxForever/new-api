package model

import (
	"fmt"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func resetPricingEndpointTestTables(t *testing.T) {
	t.Helper()
	originalMemoryCacheEnabled := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = true
	require.NoError(t, DB.AutoMigrate(&Channel{}, &Ability{}, &Model{}, &Vendor{}))
	for _, table := range []string{"abilities", "channels", "models", "vendors"} {
		require.NoError(t, DB.Exec("DELETE FROM "+table).Error)
	}
	InitChannelCache()
	InvalidatePricingCache()
	t.Cleanup(func() {
		for _, table := range []string{"abilities", "channels", "models", "vendors"} {
			require.NoError(t, DB.Exec("DELETE FROM "+table).Error)
		}
		InitChannelCache()
		InvalidatePricingCache()
		common.MemoryCacheEnabled = originalMemoryCacheEnabled
	})
}

func insertPricingEndpointChannel(t *testing.T, channelID int, channelType int, settings dto.ChannelOtherSettings) {
	t.Helper()
	channel := &Channel{
		Id:     channelID,
		Type:   channelType,
		Key:    fmt.Sprintf("key-%d", channelID),
		Status: common.ChannelStatusEnabled,
		Name:   fmt.Sprintf("channel-%d", channelID),
	}
	if settings.AdvancedCustom != nil {
		channel.SetOtherSettings(settings)
	}
	require.NoError(t, DB.Create(channel).Error)
}

func insertPricingEndpointAbility(t *testing.T, channelID int, modelName string) {
	t.Helper()
	require.NoError(t, DB.Create(&Ability{
		Group:     "default",
		Model:     modelName,
		ChannelId: channelID,
		Enabled:   true,
	}).Error)
}

func pricingEndpointAdvancedCustomConfig(routes ...dto.AdvancedCustomRoute) dto.ChannelOtherSettings {
	return dto.ChannelOtherSettings{
		AdvancedCustom: &dto.AdvancedCustomConfig{
			Routes: routes,
		},
	}
}

func pricingEndpointTypesByModel(t *testing.T) map[string][]constant.EndpointType {
	t.Helper()
	InitChannelCache()
	return pricingEndpointTypesFromPricing(GetPricing())
}

func pricingEndpointTypesFromPricing(pricings []Pricing) map[string][]constant.EndpointType {
	byModel := make(map[string][]constant.EndpointType)
	for _, pricing := range pricings {
		byModel[pricing.ModelName] = pricing.SupportedEndpointTypes
	}
	return byModel
}

func TestPricingAdvancedCustomUsesConfiguredEndpointTypes(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 101, constant.ChannelTypeAdvancedCustom, pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/chat/completions",
			UpstreamPath: "/v1/chat/completions",
		},
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/responses",
			UpstreamPath: "/v1beta/models/{model}:generateContent",
			Converter:    "openai_responses_to_gemini_generate_content",
			Models:       []string{"re:^gemini-"},
		},
	))
	insertPricingEndpointAbility(t, 101, "gemini-2.5-flash")
	insertPricingEndpointAbility(t, 101, "gpt-4o")

	byModel := pricingEndpointTypesByModel(t)

	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI,
		constant.EndpointTypeOpenAIResponse,
	}, byModel["gemini-2.5-flash"])
	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI,
	}, byModel["gpt-4o"])
}

func TestPricingModelMetadataEndpointsMergeWithAdvancedCustomInference(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 103, constant.ChannelTypeAdvancedCustom, pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/responses",
			UpstreamPath: "/v1beta/models/{model}:generateContent",
			Converter:    "openai_responses_to_gemini_generate_content",
			Models:       []string{"re:^gemini-"},
		},
	))
	insertPricingEndpointAbility(t, 103, "gemini-2.5-flash")
	require.NoError(t, DB.Create(&Model{
		ModelName: "gemini-2.5-flash",
		Endpoints: `{
			"openai": "/v1/chat/completions"
		}`,
		Status:   1,
		NameRule: NameRuleExact,
	}).Error)

	byModel := pricingEndpointTypesByModel(t)

	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAIResponse,
		constant.EndpointTypeOpenAI,
	}, byModel["gemini-2.5-flash"])
}

func TestPricingModelMetadataEndpointsCanProvideEndpointWithoutChannelInference(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 104, constant.ChannelTypeAdvancedCustom, pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/responses",
			UpstreamPath: "/v1beta/models/{model}:generateContent",
			Converter:    "openai_responses_to_gemini_generate_content",
			Models:       []string{"re:^gemini-"},
		},
	))
	insertPricingEndpointAbility(t, 104, "metadata-only-model")
	require.NoError(t, DB.Create(&Model{
		ModelName: "metadata-only-model",
		Endpoints: `{
			"openai": "/v1/chat/completions"
		}`,
		Status:   1,
		NameRule: NameRuleExact,
	}).Error)

	byModel := pricingEndpointTypesByModel(t)

	assert.Equal(t, []constant.EndpointType{constant.EndpointTypeOpenAI}, byModel["metadata-only-model"])
}

func TestPricingImageOnlyEndpointsRejectStaleTextDeclarations(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 501, constant.ChannelTypeOpenAI, dto.ChannelOtherSettings{})
	insertPricingEndpointAbility(t, 501, "gpt-image-2")
	require.NoError(t, DB.Create(&Model{
		ModelName: "gpt-image-2",
		Endpoints: `{
			"openai": "/v1/chat/completions",
			"openai-response": "/v1/responses",
			"openai-response-compact": "/v1/responses/compact",
			"anthropic": "/v1/messages",
			"gemini": "/v1beta/models/{model}:generateContent"
		}`,
		Status:   1,
		NameRule: NameRuleExact,
	}).Error)

	insertPricingEndpointChannel(t, 502, constant.ChannelTypeAdvancedCustom, pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{IncomingPath: "/v1/chat/completions", UpstreamPath: "/v1/chat/completions"},
		dto.AdvancedCustomRoute{IncomingPath: "/v1/responses", UpstreamPath: "/v1/responses"},
		dto.AdvancedCustomRoute{IncomingPath: "/v1/images/generations", UpstreamPath: "/v1/images/generations"},
	))
	insertPricingEndpointAbility(t, 502, "gpt-image-2.6-sunburst")
	require.NoError(t, DB.Create(&Model{
		ModelName: "gpt-image-2.6-sunburst",
		Endpoints: `{"image-edit": {"path": "/v1/images/edits", "method": "POST"}}`,
		Status:    1,
		NameRule:  NameRuleExact,
	}).Error)

	insertPricingEndpointChannel(t, 503, constant.ChannelTypeAdvancedCustom, pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{IncomingPath: "/v1/chat/completions", UpstreamPath: "/v1/chat/completions"},
	))
	insertPricingEndpointAbility(t, 503, "gpt-image-2-2k")
	insertPricingEndpointAbility(t, 503, "gemini-2.5-flash-image")

	byModel := pricingEndpointTypesByModel(t)
	for _, tc := range []struct {
		model string
		want  []constant.EndpointType
	}{
		{"gpt-image-2", []constant.EndpointType{constant.EndpointTypeImageGeneration}},
		{"gpt-image-2.6-sunburst", []constant.EndpointType{constant.EndpointTypeImageGeneration, "image-edit"}},
		// A chat-only custom route does not imply that Images is configured.
		{"gpt-image-2-2k", []constant.EndpointType{}},
		{"gemini-2.5-flash-image", []constant.EndpointType{constant.EndpointTypeOpenAI}},
	} {
		t.Run(tc.model, func(t *testing.T) {
			assert.Equal(t, tc.want, byModel[tc.model], "pricing must match the accepted relay protocols")
			assert.Equal(t, tc.want, GetModelSupportEndpointTypes(tc.model), "model discovery must expose the same protocols")
		})
	}
}

func TestPricingImageEndpointsCannotBeRedirectedToTextPaths(t *testing.T) {
	for _, tc := range []struct {
		name   string
		path   string
		object bool
	}{
		{"chat", "/v1/chat/completions", false},
		{"playground", "/pg/chat/completions", true},
		{"completions", "/v1/completions", false},
		{"messages", "/v1/messages", true},
		{"count-tokens", "/v1/messages/count_tokens", false},
		{"responses", "/v1/responses", true},
		{"compact-url", " https://api.example/v1/responses/compact?version=1#example ", true},
		{"gemini", "/v1beta/models/{model}:generateContent", false},
		{"gemini-stream-url", "https://api.example/v1/models/{model}:streamGenerateContent?alt=sse", true},
		{"encoded-chat", "https://api.example/v1/%63hat/completions?stream=false", true},
		{"normalized-chat", "/v1/images/../chat/completions/", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resetPricingEndpointTestTables(t)
			insertPricingEndpointChannel(t, 601, constant.ChannelTypeOpenAI, dto.ChannelOtherSettings{})
			insertPricingEndpointAbility(t, 601, "gpt-image-2")
			insertPricingEndpointAbility(t, 601, "gpt-4o")
			var endpoint any = tc.path
			if tc.object {
				endpoint = map[string]any{"path": tc.path, "method": "POST"}
			}
			imageMetadata, err := common.Marshal(map[string]any{
				"image-generation": endpoint,
				"legacy-chat":      endpoint,
				"custom-images":    "/custom/images/generate",
			})
			require.NoError(t, err)
			textMetadata, err := common.Marshal(map[string]any{"image-generation": endpoint})
			require.NoError(t, err)
			require.NoError(t, DB.Create(&Model{
				ModelName: "gpt-image-2", Endpoints: string(imageMetadata), Status: 1, NameRule: NameRuleExact,
			}).Error)
			// The global built-in Images path must also resist an override
			// supplied by another model's metadata.
			require.NoError(t, DB.Create(&Model{
				ModelName: "gpt-4o", Endpoints: string(textMetadata), Status: 1, NameRule: NameRuleExact,
			}).Error)

			byModel := pricingEndpointTypesByModel(t)
			want := []constant.EndpointType{constant.EndpointTypeImageGeneration, "custom-images"}
			assert.Equal(t, want, byModel["gpt-image-2"])
			assert.Equal(t, want, GetModelSupportEndpointTypes("gpt-image-2"))
			assert.NotContains(t, byModel["gpt-4o"], constant.EndpointTypeImageGeneration)
			paths := GetSupportedEndpointMap()
			assert.Equal(t, common.EndpointInfo{Path: "/v1/images/generations", Method: "POST"}, paths["image-generation"])
			assert.Equal(t, common.EndpointInfo{Path: "/custom/images/generate", Method: "POST"}, paths["custom-images"])
			assert.NotContains(t, paths, "legacy-chat")
		})
	}
}

func TestPricingImageEndpointPathValidationPreservesCustomAndNativeRoutes(t *testing.T) {
	resetPricingEndpointTestTables(t)
	insertPricingEndpointChannel(t, 602, constant.ChannelTypeOpenAI, dto.ChannelOtherSettings{})
	insertPricingEndpointAbility(t, 602, "gpt-image-2")
	insertPricingEndpointAbility(t, 602, "gemini-2.5-flash-image")
	require.NoError(t, DB.Create(&Model{
		ModelName: "gpt-image-2",
		Endpoints: `{
			"image-generation": {"path": "https://images.example/custom/generate?version=1", "method": "POST"},
			"image-edit": "/v1/images/edits"
		}`,
		Status:   1,
		NameRule: NameRuleExact,
	}).Error)
	require.NoError(t, DB.Create(&Model{
		ModelName: "gemini-2.5-flash-image",
		Endpoints: `{"native-image": "/v1beta/models/{model}:generateContent"}`,
		Status:    1,
		NameRule:  NameRuleExact,
	}).Error)

	byModel := pricingEndpointTypesByModel(t)
	assert.Equal(t, []constant.EndpointType{constant.EndpointTypeImageGeneration, "image-edit"}, byModel["gpt-image-2"])
	assert.Contains(t, byModel["gemini-2.5-flash-image"], constant.EndpointTypeGemini)
	assert.Contains(t, byModel["gemini-2.5-flash-image"], constant.EndpointType("native-image"))
	paths := GetSupportedEndpointMap()
	assert.Equal(t, common.EndpointInfo{Path: "https://images.example/custom/generate?version=1", Method: "POST"}, paths["image-generation"])
	assert.Equal(t, common.EndpointInfo{Path: "/v1beta/models/{model}:generateContent", Method: "POST"}, paths["native-image"])
}

func TestPricingAdvancedCustomMissingConfigFallsBackToChannelType(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 102, constant.ChannelTypeAdvancedCustom, dto.ChannelOtherSettings{})
	insertPricingEndpointAbility(t, 102, "gpt-4o")

	byModel := pricingEndpointTypesByModel(t)

	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI, constant.EndpointTypeAnthropic, constant.EndpointTypeGemini,
	}, byModel["gpt-4o"])
}

func TestPricingNativeChannelEndpointTypesUnchanged(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 201, constant.ChannelTypeOpenAI, dto.ChannelOtherSettings{})
	insertPricingEndpointChannel(t, 202, constant.ChannelTypeGemini, dto.ChannelOtherSettings{})
	insertPricingEndpointChannel(t, 203, constant.ChannelTypeAnthropic, dto.ChannelOtherSettings{})
	insertPricingEndpointAbility(t, 201, "gpt-4o")
	insertPricingEndpointAbility(t, 202, "gemini-2.5-flash")
	insertPricingEndpointAbility(t, 203, "claude-3-5-sonnet")

	byModel := pricingEndpointTypesByModel(t)

	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI, constant.EndpointTypeAnthropic, constant.EndpointTypeGemini,
	}, byModel["gpt-4o"])
	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeGemini, constant.EndpointTypeOpenAI, constant.EndpointTypeAnthropic,
	}, byModel["gemini-2.5-flash"])
	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeAnthropic, constant.EndpointTypeOpenAI, constant.EndpointTypeGemini,
	}, byModel["claude-3-5-sonnet"])
}

func TestInitChannelCacheInvalidatesPricingCache(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 301, constant.ChannelTypeAdvancedCustom, pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/chat/completions",
			UpstreamPath: "/v1/chat/completions",
		},
	))
	insertPricingEndpointAbility(t, 301, "gemini-3.5-flash")
	InitChannelCache()

	initial := pricingEndpointTypesByModel(t)
	require.Equal(t, []constant.EndpointType{constant.EndpointTypeOpenAI}, initial["gemini-3.5-flash"])

	var channel Channel
	require.NoError(t, DB.First(&channel, "id = ?", 301).Error)
	channel.SetOtherSettings(pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/chat/completions",
			UpstreamPath: "/v1/chat/completions",
		},
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/responses",
			UpstreamPath: "/v1beta/models/{model}:generateContent",
			Converter:    "openai_responses_to_gemini_generate_content",
			Models:       []string{"re:^gemini-"},
		},
	))
	require.NoError(t, DB.Model(&Channel{}).Where("id = ?", 301).Update("settings", channel.OtherSettings).Error)
	InitChannelCache()

	updated := pricingEndpointTypesByModel(t)
	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI,
		constant.EndpointTypeOpenAIResponse,
	}, updated["gemini-3.5-flash"])
}

func TestInitChannelCacheInvalidatesStartupPricingBuiltBeforeChannelCache(t *testing.T) {
	resetPricingEndpointTestTables(t)

	insertPricingEndpointChannel(t, 302, constant.ChannelTypeAdvancedCustom, pricingEndpointAdvancedCustomConfig(
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/chat/completions",
			UpstreamPath: "/v1/chat/completions",
		},
		dto.AdvancedCustomRoute{
			IncomingPath: "/v1/responses",
			UpstreamPath: "/v1beta/models/{model}:generateContent",
			Converter:    "openai_responses_to_gemini_generate_content",
			Models:       []string{"re:^gemini-"},
		},
	))
	insertPricingEndpointAbility(t, 302, "gemini-3.5-flash")

	staleByModel := pricingEndpointTypesFromPricing(GetPricing())
	require.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI, constant.EndpointTypeAnthropic, constant.EndpointTypeGemini,
	}, staleByModel["gemini-3.5-flash"])

	InitChannelCache()

	rebuiltByModel := pricingEndpointTypesFromPricing(GetPricing())
	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI,
		constant.EndpointTypeOpenAIResponse,
	}, rebuiltByModel["gemini-3.5-flash"])
}

func TestCacheUpdateChannelSyncsAdvancedCustomConfig(t *testing.T) {
	resetPricingEndpointTestTables(t)

	channel := &Channel{
		Id:     401,
		Type:   constant.ChannelTypeAdvancedCustom,
		Key:    "key-401",
		Status: common.ChannelStatusEnabled,
		Name:   "channel-401",
	}
	channel.SetOtherSettings(pricingEndpointAdvancedCustomConfig(dto.AdvancedCustomRoute{
		IncomingPath: "/v1/responses",
		UpstreamPath: "/v1beta/models/{model}:generateContent",
		Converter:    "openai_responses_to_gemini_generate_content",
	}))
	CacheUpdateChannel(channel)

	require.NotNil(t, channel2advancedCustomConfig[401])
	assert.Equal(t, []constant.EndpointType{constant.EndpointTypeOpenAIResponse}, channel2advancedCustomConfig[401].SupportedEndpointTypesForModel("gemini-3.5-flash"))

	channel.SetOtherSettings(pricingEndpointAdvancedCustomConfig(dto.AdvancedCustomRoute{
		IncomingPath: "/v1/chat/completions",
		UpstreamPath: "/v1/chat/completions",
	}))
	CacheUpdateChannel(channel)

	require.NotNil(t, channel2advancedCustomConfig[401])
	assert.Equal(t, []constant.EndpointType{constant.EndpointTypeOpenAI}, channel2advancedCustomConfig[401].SupportedEndpointTypesForModel("gemini-3.5-flash"))

	channel.Type = constant.ChannelTypeOpenAI
	CacheUpdateChannel(channel)

	assert.Nil(t, channel2advancedCustomConfig[401])
}
