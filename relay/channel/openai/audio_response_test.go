package openai

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/iotest"

	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type trackedAudioBody struct {
	io.Reader
	closed bool
}

func (body *trackedAudioBody) Close() error {
	body.closed = true
	return nil
}

type disconnectedAudioWriter struct {
	gin.ResponseWriter
}

func (writer disconnectedAudioWriter) Write([]byte) (int, error) {
	return 0, io.ErrClosedPipe
}

func TestTTSAudioResponseFailureDoesNotReportSuccess(t *testing.T) {
	for _, tc := range []struct {
		name string
		body io.Reader
	}{
		{"upstream disconnects before audio", iotest.ErrReader(io.ErrUnexpectedEOF)},
		{"upstream disconnects after partial audio", io.MultiReader(bytes.NewReader([]byte("partial")), iotest.ErrReader(io.ErrUnexpectedEOF))},
		{"upstream returns empty audio", bytes.NewReader(nil)},
		{"reading is cancelled", iotest.ErrReader(context.Canceled)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
			body := &trackedAudioBody{Reader: tc.body}
			resp := &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": {"audio/mpeg"}, "Content-Length": {"100"}},
				Body:       body,
			}
			info := &relaycommon.RelayInfo{RelayMode: relayconstant.RelayModeAudioSpeech}
			info.SetEstimatePromptTokens(5)

			usage, apiErr := (&Adaptor{}).DoResponse(c, resp, info)

			require.NotNil(t, apiErr)
			assert.Equal(t, http.StatusBadGateway, apiErr.StatusCode)
			assert.True(t, types.IsSkipRetryError(apiErr), "an accepted generation must not be submitted again")
			assert.Nil(t, usage, "a failed delivery must not reach successful usage settlement")
			assert.False(t, c.Writer.Written(), "the caller must still be able to return a JSON error")
			assert.Empty(t, recorder.Body.Bytes())
			assert.Empty(t, recorder.Header().Get("Content-Type"))
			assert.Empty(t, recorder.Header().Get("Content-Length"))
			assert.True(t, body.closed)
		})
	}
}

func TestTTSAudioClientCancellationKeepsAccountingWithoutReportingSuccess(t *testing.T) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil).WithContext(ctx)
	body := &trackedAudioBody{Reader: iotest.ErrReader(context.Canceled)}
	resp := &http.Response{StatusCode: http.StatusOK, Body: body, Header: http.Header{"Content-Type": {"audio/mpeg"}}}
	info := &relaycommon.RelayInfo{RelayMode: relayconstant.RelayModeAudioSpeech}
	info.SetEstimatePromptTokens(5)

	result, apiErr := (&Adaptor{}).DoResponse(c, resp, info)

	require.Nil(t, apiErr, "client cancellation must not introduce an automatic refund or retry")
	usage, ok := result.(*dto.Usage)
	require.True(t, ok)
	assert.Equal(t, 5, usage.TotalTokens)
	assert.Equal(t, 499, c.Writer.Status())
	assert.False(t, c.Writer.Written())
	assert.Empty(t, recorder.Header().Get("Content-Type"))
	assert.True(t, body.closed)
}

func TestTTSAudioResponseRetainsUsageAfterCompleteGeneration(t *testing.T) {
	for _, disconnected := range []bool{false, true} {
		name := "complete audio is returned"
		if disconnected {
			name = "client disconnect does not erase generated usage"
		}
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
			if disconnected {
				c.Writer = disconnectedAudioWriter{ResponseWriter: c.Writer}
			}
			audio := bytes.Repeat([]byte{1}, 48000)
			body := &trackedAudioBody{Reader: bytes.NewReader(audio)}
			resp := &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"audio/pcm"}}, Body: body}
			info := &relaycommon.RelayInfo{
				RelayMode: relayconstant.RelayModeAudioSpeech,
				Request:   &dto.AudioRequest{ResponseFormat: "pcm"},
			}
			info.SetEstimatePromptTokens(5)

			result, apiErr := (&Adaptor{}).DoResponse(c, resp, info)

			require.Nil(t, apiErr)
			usage, ok := result.(*dto.Usage)
			require.True(t, ok)
			require.NotNil(t, usage)
			assert.Equal(t, 5, usage.PromptTokens)
			assert.Equal(t, 17, usage.CompletionTokenDetails.AudioTokens)
			assert.Equal(t, 22, usage.TotalTokens)
			assert.Equal(t, http.StatusOK, recorder.Code)
			if !disconnected {
				assert.Equal(t, audio, recorder.Body.Bytes())
			}
			assert.True(t, body.closed)
		})
	}
}
