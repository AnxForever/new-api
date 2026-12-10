package middleware

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupVoicePackageMiddlewareTest(t *testing.T) (*model.VoicePackageKey, string) {
	t.Helper()
	previousDB := model.DB
	database, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, database.AutoMigrate(&model.User{}, &model.VoiceTeam{}, &model.VoiceTeamMember{}, &model.VoicePackageKey{}))
	model.DB = database
	t.Cleanup(func() { model.DB = previousDB })
	gin.SetMode(gin.TestMode)
	t.Setenv("VOICE_PACKAGE_WORKBENCH_ORIGINS", "https://11labs.fans")
	now := time.Now().Unix()
	require.NoError(t, database.Create(&model.User{Id: 1, Username: "package-owner", Status: common.UserStatusEnabled}).Error)
	require.NoError(t, database.Create(&model.VoiceTeam{
		Id: 7, Size: 1, LeaderId: 1, InviteCode: "package7", Status: model.VoiceTeamStatusActive,
		StartTime: now - 60, EndTime: now + 3600,
	}).Error)
	require.NoError(t, database.Create(&model.VoiceTeamMember{TeamId: 7, UserId: 1, JoinedAt: now}).Error)
	plaintext := model.VoicePackageKeyPrefix + strings.Repeat("a", 48)
	key := &model.VoicePackageKey{
		TeamId: 7, MemberId: 1, UserId: 1, Name: "client",
		KeyHash: model.HashVoicePackageKey(plaintext), KeyPrefix: plaintext[:12], CreatedAt: now,
	}
	require.NoError(t, database.Create(key).Error)
	return key, plaintext
}

func voicePackageMiddlewareRequest(handler gin.HandlerFunc, host, authorization, apiKey, forwardedHost string) *httptest.ResponseRecorder {
	router := gin.New()
	router.POST("/v1/voice-package/audio/speech", handler, func(c *gin.Context) { c.Status(http.StatusNoContent) })
	request := httptest.NewRequest(http.MethodPost, "/v1/voice-package/audio/speech", nil)
	request.Host = host
	if authorization != "" {
		request.Header.Set("Authorization", authorization)
	}
	if apiKey != "" {
		request.Header.Set("x-api-key", apiKey)
	}
	if forwardedHost != "" {
		request.Header.Set("X-Forwarded-Host", forwardedHost)
	}
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)
	return recorder
}

func TestVoicePackageWorkbenchRejectsRelayAndSpoofedForwardedHost(t *testing.T) {
	setupVoicePackageMiddlewareTest(t)
	allowed := voicePackageMiddlewareRequest(VoicePackageWorkbench(), "11labs.fans", "", "", "")
	assert.Equal(t, http.StatusNoContent, allowed.Code)

	relay := voicePackageMiddlewareRequest(VoicePackageWorkbench(), "11lab.cn", "", "", "11labs.fans")
	assert.Equal(t, http.StatusNotFound, relay.Code, "a client-supplied forwarded host cannot bypass the gate")
}

func TestVoicePackageKeyAuthRejectsDisabledAndDeletedOwners(t *testing.T) {
	key, plaintext := setupVoicePackageMiddlewareTest(t)
	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", key.UserId).Update("status", common.UserStatusDisabled).Error)
	disabled := voicePackageMiddlewareRequest(VoicePackageKeyAuth(), "11labs.fans", "Bearer "+plaintext, "", "")
	assert.Equal(t, http.StatusUnauthorized, disabled.Code)

	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", key.UserId).Update("status", common.UserStatusEnabled).Error)
	require.NoError(t, model.DB.Delete(&model.User{}, key.UserId).Error)
	deleted := voicePackageMiddlewareRequest(VoicePackageKeyAuth(), "11labs.fans", "Bearer "+plaintext, "", "")
	assert.Equal(t, http.StatusUnauthorized, deleted.Code)
}

func TestVoicePackageKeyAuthAcceptsBearerAndRawKeyAndRejectsInvalidLifecycle(t *testing.T) {
	key, plaintext := setupVoicePackageMiddlewareTest(t)
	bearer := voicePackageMiddlewareRequest(VoicePackageKeyAuth(), "11labs.fans", "Bearer "+plaintext, "", "")
	assert.Equal(t, http.StatusNoContent, bearer.Code)
	raw := voicePackageMiddlewareRequest(VoicePackageKeyAuth(), "11labs.fans", "", plaintext, "")
	assert.Equal(t, http.StatusNoContent, raw.Code)

	for _, tc := range []struct {
		name          string
		authorization string
		apiKey        string
	}{
		{name: "missing"},
		{name: "malformed", authorization: "Bearer short"},
		{name: "unknown", authorization: "Bearer " + model.VoicePackageKeyPrefix + strings.Repeat("b", 48)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := voicePackageMiddlewareRequest(VoicePackageKeyAuth(), "11labs.fans", tc.authorization, tc.apiKey, "")
			assert.Equal(t, http.StatusUnauthorized, response.Code)
		})
	}

	require.NoError(t, model.DB.Model(key).Update("revoked_at", common.GetTimestamp()).Error)
	revoked := voicePackageMiddlewareRequest(VoicePackageKeyAuth(), "11labs.fans", "Bearer "+plaintext, "", "")
	assert.Equal(t, http.StatusUnauthorized, revoked.Code)

	require.NoError(t, model.DB.Model(key).Update("revoked_at", 0).Error)
	require.NoError(t, model.DB.Model(&model.VoiceTeam{}).Where("id = ?", key.TeamId).Update("end_time", time.Now().Add(-time.Minute).Unix()).Error)
	expired := voicePackageMiddlewareRequest(VoicePackageKeyAuth(), "11labs.fans", "Bearer "+plaintext, "", "")
	assert.Equal(t, http.StatusUnauthorized, expired.Code)
}
