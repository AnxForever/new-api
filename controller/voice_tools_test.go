package controller

import (
	"net/http"
	"net/http/httptest"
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
