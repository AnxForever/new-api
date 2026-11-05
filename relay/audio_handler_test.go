package relay

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestResolveOwnVoice(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.UserVoice{}))
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-old", Status: "done", CreatedAt: 100}).Error)
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-new", Status: "done", CreatedAt: 200}).Error)
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-processing", Status: "processing", CreatedAt: 300}).Error)

	caller := func(userId int) *gin.Context {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Set("id", userId)
		return c
	}

	t.Run("real voice ids pass through", func(t *testing.T) {
		for _, voice := range []string{"d66c92f7-4876-4414-a2e4-73ef383648f0", "alloy", "my-clone-2", ""} {
			got, apiErr := resolveOwnVoice(caller(5), voice)
			require.Nil(t, apiErr)
			assert.Equal(t, voice, got)
		}
	})

	t.Run("alias resolves to the caller's newest finished clone", func(t *testing.T) {
		got, apiErr := resolveOwnVoice(caller(5), " MY-CLONE ")
		require.Nil(t, apiErr)
		assert.Equal(t, "voice-new", got)
	})

	t.Run("legacy tuning preserves authorized alias resolution", func(t *testing.T) {
		got, apiErr := resolveOwnVoice(caller(5), "my-clone~s~legacy-tuning")
		require.Nil(t, apiErr)
		assert.Equal(t, "voice-new~s~legacy-tuning", got)
	})

	t.Run("legacy tuning cannot bypass private clone ownership", func(t *testing.T) {
		require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-private", Status: "done", Visibility: model.VoiceVisibilityPrivate}).Error)
		_, apiErr := resolveOwnVoice(caller(6), "voice-private~s~legacy-tuning")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusForbidden, apiErr.StatusCode)
	})

	t.Run("alias rejects a caller without clones", func(t *testing.T) {
		_, apiErr := resolveOwnVoice(caller(6), "my-clone")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusBadRequest, apiErr.StatusCode)
	})
}
