package controller

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestVoiceToolTaskIDsAreValidated(t *testing.T) {
	require.True(t, validVoiceTaskID("a3a91c39-b886-42b4-a84c-26dbdc12e648"))
	require.True(t, validVoiceTaskID("Task_12345678"))
	require.False(t, validVoiceTaskID("short"))
	require.False(t, validVoiceTaskID("../../etc/passwd"))
	require.False(t, validVoiceTaskID("has space within"))
	require.False(t, validVoiceTaskID("has/slash1234"))
}

func TestVoiceToolTaskPaths(t *testing.T) {
	require.Equal(t, "/v1/history", voiceToolListPath("tts"))
	require.Equal(t, "/v1/speech-to-text", voiceToolListPath("stt"))
	require.Equal(t, "/v1/aidubbing/history", voiceToolListPath("dubbing"))
	require.Equal(t, "/v1/voice-changer/history", voiceToolListPath("changer"))

	require.Equal(t, "/v1/history/abc12345/audio", voiceToolTaskPath("tts", "abc12345", "/audio"))
	require.Equal(t, "/v1/speech-to-text/abc12345", voiceToolTaskPath("stt", "abc12345", ""))
	require.Equal(t, "/v1/aidubbing/history/abc12345/retry", voiceToolTaskPath("dubbing", "abc12345", "/retry"))
	require.Equal(t, "/v1/voice-changer/history/abc12345/srt", voiceToolTaskPath("changer", "abc12345", "/srt"))
}

func TestWriteVoiceToolJSONAcceptsEmptyDeleteResponse(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	writeVoiceToolJSON(c, http.StatusNoContent, nil)
	require.Equal(t, http.StatusOK, recorder.Code)
	require.Contains(t, recorder.Body.String(), `"success":true`)
}

// The requested music length becomes a billing multiplier, so every bound must
// be enforced before the handler resolves a channel or pre-consumes quota.
func TestAPIMusicRejectsInvalidRequests(t *testing.T) {
	gin.SetMode(gin.TestMode)
	cases := []struct {
		name string
		body string
		want string
	}{
		{"empty prompt", `{"prompt":"   ","music_length_ms":30000}`, "请填写音乐描述或作曲计划"},
		{"prompt too long", `{"prompt":"` + strings.Repeat("音", 2001) + `","music_length_ms":30000}`, "音乐描述不能超过 2000 个字符"},
		{"length too short", `{"prompt":"soft piano","music_length_ms":2999}`, "音乐时长必须在 3 秒到 10 分钟之间"},
		{"length too long", `{"prompt":"soft piano","music_length_ms":600001}`, "音乐时长必须在 3 秒到 10 分钟之间"},
		{"negative length", `{"prompt":"soft piano","music_length_ms":-5000}`, "音乐时长必须在 3 秒到 10 分钟之间"},
		{"prompt and plan together", `{"prompt":"soft piano","composition_plan":{"chunks":[{"duration_ms":30000}]}}`, "音乐描述与作曲计划只能二选一"},
		{"plan with a length", `{"composition_plan":{"chunks":[{"duration_ms":30000}]},"music_length_ms":30000}`, "music_length_ms 仅支持"},
		{"unknown model", `{"prompt":"soft piano","music_length_ms":30000,"model_id":"music_v9"}`, "不支持的音乐模型"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/music", strings.NewReader(tc.body))
			handleBilledMusic(c, false, musicEndpointStandard)
			require.Equal(t, http.StatusBadRequest, recorder.Code)
			require.Contains(t, recorder.Body.String(), tc.want)
		})
	}
}
