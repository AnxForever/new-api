package controller

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRelayRejectsSpeechModelsBeforeBillingOrChannelRequests(t *testing.T) {
	for _, tc := range []struct {
		name   string
		format types.RelayFormat
		path   string
		body   string
		model  string
	}{
		{"chat", types.RelayFormatOpenAI, "/v1/chat/completions", `{"model":"eleven-flash-v2.5","messages":[{"role":"user","content":"fixture"}]}`, "eleven-flash-v2.5"},
		{"responses", types.RelayFormatOpenAIResponses, "/v1/responses", `{"model":"tts-1","input":"fixture"}`, "tts-1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(response)
			c.Request = httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
			c.Request.Header.Set("Content-Type", "application/json")
			common.SetContextKey(c, constant.ContextKeyOriginalModel, tc.model)
			// No database, wallet or channel is configured: validation must
			// finish before those boundaries are reached.
			require.NotPanics(t, func() { Relay(c, tc.format) })
			assert.Equal(t, http.StatusBadRequest, response.Code)
			assert.Contains(t, response.Body.String(), "/v1/audio/speech")
		})
	}
}

func TestSpeechModelEndpointValidationKeepsChatAudioAndSpeechContractsDistinct(t *testing.T) {
	for _, tc := range []struct {
		name     string
		model    string
		format   types.RelayFormat
		rejected bool
	}{
		{"tts chat", "tts-1", types.RelayFormatOpenAI, true},
		{"tts claude", "gpt-4o-mini-tts", types.RelayFormatClaude, true},
		{"tts gemini", "eleven-v4", types.RelayFormatGemini, true},
		{"tts compact responses", "eleven-flash-v2.5", types.RelayFormatOpenAIResponsesCompaction, true},
		{"speech endpoint", "tts-1", types.RelayFormatOpenAIAudio, false},
		{"normal chat", "gemini-3.8-flash", types.RelayFormatOpenAI, false},
		{"multimodal chat audio", "gpt-4o-audio-preview", types.RelayFormatOpenAI, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validateSpeechModelEndpoint(tc.model, tc.format)
			if tc.rejected {
				assert.Error(t, err)
			} else {
				assert.NoError(t, err)
			}
		})
	}
}
