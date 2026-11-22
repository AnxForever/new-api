/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
package openai

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type failingReader struct{ err error }

func (r *failingReader) Read([]byte) (int, error) { return 0, r.err }

func chunkedInfo() *relaycommon.RelayInfo {
	return &relaycommon.RelayInfo{
		IsStream: true,
		Request:  &dto.AudioRequest{StreamFormat: "chunked"},
	}
}

func chunkedContext() (*gin.Context, *httptest.ResponseRecorder) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
	return c, recorder
}

func upstreamResponse(contentType string, body io.Reader) *http.Response {
	header := http.Header{}
	header.Set("Content-Type", contentType)
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     header,
		Body:       io.NopCloser(body),
	}
}

func TestChunkedSpeechBillsByDurationFromTheWireBitrate(t *testing.T) {
	c, recorder := chunkedContext()
	body := strings.NewReader(strings.Repeat("a", 32000))
	usage, apiError := OpenaiTTSHandler(c, upstreamResponse("audio/mpeg", body), chunkedInfo())
	require.Nil(t, apiError)
	require.NotNil(t, usage)
	// 32000 bytes at 128 kbit/s is exactly 2 s; ceil(2)/60*1000 rounds to 33.
	assert.Equal(t, 33, usage.CompletionTokenDetails.AudioTokens)
	assert.Equal(t, 33, usage.CompletionTokens)
	assert.Equal(t, 33, usage.TotalTokens)
	assert.Equal(t, 200, recorder.Code)
	assert.Equal(t, "audio/mpeg", recorder.Header().Get("Content-Type"))
	assert.Equal(t, 32000, recorder.Body.Len())
}

func TestChunkedSpeechFallsBackToSizeEstimateForOtherFormats(t *testing.T) {
	c, recorder := chunkedContext()
	usage, apiError := OpenaiTTSHandler(
		c,
		upstreamResponse("audio/wav", strings.NewReader(strings.Repeat("a", 2500))),
		chunkedInfo(),
	)
	require.Nil(t, apiError)
	// 2.5 KB of an unknown format bills by the KB heuristic: ceil(2.5) = 3.
	assert.Equal(t, 3, usage.CompletionTokenDetails.AudioTokens)
	assert.Equal(t, 200, recorder.Code)
}

func TestChunkedSpeechTruncatesAndSettlesWhenUpstreamDiesMidStream(t *testing.T) {
	c, recorder := chunkedContext()
	body := io.MultiReader(
		strings.NewReader(strings.Repeat("a", 10000)),
		&failingReader{err: io.ErrUnexpectedEOF},
	)
	usage, apiError := OpenaiTTSHandler(c, upstreamResponse("audio/mpeg", body), chunkedInfo())
	require.Nil(t, apiError)
	require.NotNil(t, usage)
	// 10000 bytes = 0.625 s; the ceiling makes it one billable minute-step.
	assert.Equal(t, 17, usage.CompletionTokenDetails.AudioTokens)
	assert.Equal(t, 200, recorder.Code)
	assert.Equal(t, 10000, recorder.Body.Len())
}

func TestChunkedSpeechFailsBeforeAnyByteWithoutCommitting(t *testing.T) {
	c, recorder := chunkedContext()
	usage, apiError := OpenaiTTSHandler(
		c,
		upstreamResponse("audio/mpeg", &failingReader{err: io.ErrUnexpectedEOF}),
		chunkedInfo(),
	)
	require.Nil(t, usage)
	require.NotNil(t, apiError)
	assert.True(t, types.IsSkipRetryError(apiError))
	// No status line, no content type: the relay may still retry elsewhere.
	assert.Empty(t, recorder.Header().Get("Content-Type"))
	assert.Equal(t, 0, recorder.Body.Len())
}

func TestChunkedSpeechReportsAnEmptyUpstreamBody(t *testing.T) {
	c, recorder := chunkedContext()
	usage, apiError := OpenaiTTSHandler(
		c,
		upstreamResponse("audio/mpeg", strings.NewReader("")),
		chunkedInfo(),
	)
	require.Nil(t, usage)
	require.NotNil(t, apiError)
	assert.Empty(t, recorder.Header().Get("Content-Type"))
}

func TestChunkedSpeechReports499WhenTheCallerAbortsBeforeTheFirstByte(t *testing.T) {
	c, recorder := chunkedContext()
	ctx, cancel := context.WithCancel(c.Request.Context())
	cancel()
	c.Request = c.Request.WithContext(ctx)
	usage, apiError := OpenaiTTSHandler(
		c,
		upstreamResponse("audio/mpeg", &failingReader{err: io.ErrUnexpectedEOF}),
		chunkedInfo(),
	)
	require.Nil(t, apiError)
	require.NotNil(t, usage)
	// gin defers the status line until a body write, so read it from the
	// writer; the recorder never receives a commit for a 499 marker.
	assert.Equal(t, 499, c.Writer.Status())
	assert.Equal(t, 0, recorder.Body.Len())
}
