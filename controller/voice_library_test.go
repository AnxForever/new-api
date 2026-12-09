package controller

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNormalizeVoiceLibraryName(t *testing.T) {
	name, err := normalizeVoiceLibraryName("  Viraj  ")
	require.NoError(t, err)
	assert.Equal(t, "Viraj", name)

	_, err = normalizeVoiceLibraryName("   ")
	require.Error(t, err)

	long := make([]rune, 101)
	for i := range long {
		long[i] = '音'
	}
	_, err = normalizeVoiceLibraryName(string(long))
	require.Error(t, err)
}

func TestVoiceIdFromAdapter(t *testing.T) {
	voiceId, err := voiceIdFromAdapter([]byte(`{"voice_id":"abc123","key_id":"x"}`))
	require.NoError(t, err)
	assert.Equal(t, "abc123", voiceId)

	_, err = voiceIdFromAdapter([]byte(`{"key_id":"x"}`))
	require.Error(t, err)

	_, err = voiceIdFromAdapter([]byte(`not json`))
	require.Error(t, err)
}

func TestGetUserVoicePreviewRejectsUnsupportedSourcesAndUnsafeIDs(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, target := range []string{
		"/api/user/voices/preview?source=default&voice_id=abc123",
		"/api/user/voices/preview?source=fish&voice_id=bad%2Fid",
		"/api/user/voices/preview?source=fish&voice_id=",
	} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodGet, target, nil)
		GetUserVoicePreview(c)
		assert.Contains(t, recorder.Body.String(), `"success":false`)
	}
}

func TestVoiceLibraryAdapterMessageNeverLeaksEnglishOnlyText(t *testing.T) {
	assert.Equal(t, "自定义说明", voiceLibraryAdapterMessage(409, []byte(`{"message":"自定义说明"}`)))
	assert.NotEmpty(t, voiceLibraryAdapterMessage(502, []byte(`{}`)))
}
