package controller

import (
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/relay"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestMappedSpeechBillingCountsCharactersBeforeConsumption(t *testing.T) {
	oldCount := constant.CountToken
	constant.CountToken = true
	t.Cleanup(func() { constant.CountToken = oldCount })
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Set("model_mapping", `{"gpt-4o-mini-tts":"speech-alias","speech-alias":"eleven-v4-turbo"}`)
	common.SetContextKey(ctx, constant.ContextKeyOriginalModel, "gpt-4o-mini-tts")
	request := &dto.AudioRequest{Model: "gpt-4o-mini-tts", Input: "声音价格核查。 😀\n"}
	info := &relaycommon.RelayInfo{OriginModelName: request.Model, RelayFormat: types.RelayFormatOpenAIAudio}
	meta, err := relay.MappedAudioTokenCountMeta(ctx, info, request)
	require.NoError(t, err)
	count, err := service.EstimateRequestToken(ctx, meta, info)
	require.NoError(t, err)
	require.Equal(t, 10, count, "mapped provider bills Chinese, whitespace and emoji code points")
	require.Equal(t, "gpt-4o-mini-tts", request.Model, "public model and price lookup must be preserved")
	require.Equal(t, "eleven-v4-turbo", info.UpstreamModelName)
}

func TestUnmappedOpenAISpeechPreservesTokenBilling(t *testing.T) {
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	request := &dto.AudioRequest{Model: "gpt-4o-mini-tts", Input: "声音价格核查。"}
	meta, err := relay.MappedAudioTokenCountMeta(ctx, &relaycommon.RelayInfo{}, request)
	require.NoError(t, err)
	require.Equal(t, types.TokenTypeTokenizer, meta.TokenType)
}

func TestMappedSpeechRejectsCyclesBeforeConsumption(t *testing.T) {
	ctx, _ := gin.CreateTestContext(httptest.NewRecorder())
	ctx.Set("model_mapping", `{"gpt-4o-mini-tts":"alias","alias":"gpt-4o-mini-tts"}`)
	request := &dto.AudioRequest{Model: "gpt-4o-mini-tts", Input: "test"}
	info := &relaycommon.RelayInfo{OriginModelName: request.Model}
	_, err := relay.MappedAudioTokenCountMeta(ctx, info, request)
	require.ErrorContains(t, err, "model_mapping_contains_cycle")
}
