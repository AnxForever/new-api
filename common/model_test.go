package common_test

import (
	"fmt"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/stretchr/testify/assert"
)

func TestImageOnlyModelsDoNotAdvertiseChatEndpoints(t *testing.T) {
	for _, name := range []string{
		"gpt-image-2", "gpt-image-2-2k", "gpt-image-2-4k", "gpt-image-2.5",
		"gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2.6",
		"gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "openai/GPT-IMAGE-2",
		"chatgpt-image-latest", "dall-e", "dall-e-3", "imagen-4.0-generate-preview",
		"qwen-image-edit", "z-image", "FLUX.1-schnell", "wan2.7-image-pro",
	} {
		t.Run(name, func(t *testing.T) {
			assert.True(t, common.IsImageOnlyModel(name))
			for _, channelType := range []int{
				constant.ChannelTypeOpenAI, constant.ChannelTypeOpenRouter,
				constant.ChannelTypeSub2API, constant.ChannelTypeNewAPI,
				constant.ChannelTypeXai, constant.ChannelTypeGemini,
			} {
				t.Run(fmt.Sprint(channelType), func(t *testing.T) {
					assert.Equal(t, []constant.EndpointType{constant.EndpointTypeImageGeneration},
						common.GetEndpointTypesByChannelType(channelType, name))
				})
			}
		})
	}
}

func TestImageModelClassificationPreservesMultimodalChat(t *testing.T) {
	for _, name := range []string{
		"gemini-2.5-flash-image", "gemini-3.1-flash-image-preview", "google/gemini-3-pro-image",
		"nanobanana-pro", "gpt-4o", "custom-gpt-image-chat",
		"wanx2.1-i2v-plus", "", "custom-image-model",
	} {
		t.Run(name, func(t *testing.T) {
			assert.False(t, common.IsImageOnlyModel(name))
		})
	}
	for _, tc := range []struct {
		channelType int
		modelName   string
	}{
		{constant.ChannelTypeGemini, "gemini-2.5-flash-image"},
		{constant.ChannelTypeVertexAi, "gemini-3.1-flash-image-preview"},
		{constant.ChannelTypeOpenAI, "gpt-4o"},
	} {
		t.Run(tc.modelName, func(t *testing.T) {
			endpoints := common.GetEndpointTypesByChannelType(tc.channelType, tc.modelName)
			assert.Contains(t, endpoints, constant.EndpointTypeOpenAI)
			assert.Contains(t, endpoints, constant.EndpointTypeGemini)
		})
	}
}

func TestWanEndpointsDistinguishImagesFromVideos(t *testing.T) {
	for _, name := range []string{
		"wan2.7-image-pro", "wan2.7-image", "wan2.6-image", "wan2.6-t2i",
		"wan2.5-t2i-preview", "wan2.2-t2i-flash", "wan2.2-t2i-plus",
		"wanx2.1-t2i-turbo", "wanx2.1-t2i-plus", "wanx2.0-t2i-turbo",
	} {
		t.Run(name, func(t *testing.T) {
			assert.Contains(t, common.GetEndpointTypesByChannelType(constant.ChannelTypeAli, name), constant.EndpointTypeImageGeneration)
		})
	}
	for _, name := range []string{
		"wanx2.1-t2v-plus", "wanx2.1-t2v-turbo", "wanx2.1-i2v-plus", "wanx2.1-i2v-turbo",
	} {
		t.Run(name, func(t *testing.T) {
			assert.NotContains(t, common.GetEndpointTypesByChannelType(constant.ChannelTypeAli, name), constant.EndpointTypeImageGeneration)
		})
	}
}

// The speech channels carry the vendor's own model ids alongside the site's
// hyphenated aliases, so both spellings must stay off the three chat
// protocols; otherwise /v1/models and the model plaza offer audio for chat.
func TestSpeechModelsStayOffTheChatEndpoints(t *testing.T) {
	for _, name := range []string{
		"eleven_v3", "eleven_v3_conversational", "eleven_multilingual_v2",
		"eleven_flash_v2_5", "eleven_turbo_v2_5", "eleven_monolingual_v1",
		"eleven-v3", "eleven-v4-turbo", "vibi-tts",
		// The bare vendor name is its own channel alias, so it needs the same
		// treatment as the suffixed ones.
		"eleven",
	} {
		t.Run(name, func(t *testing.T) {
			assert.False(t, common.IsLLMChatModel(name))
			endpoints := common.GetEndpointTypesByChannelType(constant.ChannelTypeOpenAI, name)
			assert.NotContains(t, endpoints, constant.EndpointTypeAnthropic)
			assert.NotContains(t, endpoints, constant.EndpointTypeGemini)
		})
	}
}

// /v1/models reports the DeepSeek Search and Fetch routing names with their
// own endpoint on the channels that relay them; chat models keep their list.
func TestDeepSeekToolRoutingNamesReportTheirEndpoint(t *testing.T) {
	for _, channelType := range []int{constant.ChannelTypeDeepSeek, constant.ChannelTypeNewAPI} {
		assert.Equal(t, []constant.EndpointType{constant.EndpointTypeDeepSeekToolsSearch}, common.GetEndpointTypesByChannelType(channelType, constant.DeepSeekSearchModel))
		assert.Equal(t, []constant.EndpointType{constant.EndpointTypeDeepSeekToolsFetch}, common.GetEndpointTypesByChannelType(channelType, constant.DeepSeekFetchModel))
	}
	assert.Equal(t, []constant.EndpointType{
		constant.EndpointTypeOpenAI, constant.EndpointTypeAnthropic, constant.EndpointTypeGemini,
	}, common.GetEndpointTypesByChannelType(constant.ChannelTypeDeepSeek, "deepseek-flash"))
}
