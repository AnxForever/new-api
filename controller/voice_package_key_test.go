package controller

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func setupVoicePackageSpeechTest(t *testing.T, status int, response []byte) (*model.VoicePackageKey, *model.Channel, *[]byte) {
	t.Helper()
	db := setupVoiceCatalogDB(t)
	require.NoError(t, db.AutoMigrate(
		&model.VoiceTeam{}, &model.VoiceTeamMember{}, &model.VoiceTeamCharUsage{},
		&model.VoicePackageSpeechRequest{}, &model.VoicePackageKey{}, &model.UserVoice{},
	))
	now := common.GetTimestamp()
	team := &model.VoiceTeam{
		Id: 7, Size: 1, LeaderId: 1, InviteCode: "package7", Status: model.VoiceTeamStatusActive,
		KeyId: "abcd1234", StartTime: now - 60, EndTime: now + 3600,
	}
	require.NoError(t, db.Create(team).Error)
	require.NoError(t, db.Create(&model.VoiceTeamMember{
		TeamId: team.Id, UserId: 1, UserSubscriptionId: 77, CharsLimit: 60000, JoinedAt: now,
	}).Error)
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 1, VoiceId: "site-voice", UpstreamVoiceId: "upstream-voice", VoiceName: "Mine",
		Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, Group: model.ElevenLabsCloneGroup,
	}).Error)
	key, _, err := model.CreateVoicePackageKey(1, "client")
	require.NoError(t, err)

	var captured []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		captured, _ = io.ReadAll(r.Body)
		assert.Equal(t, voicePackageSpeechPath, r.URL.Path)
		assert.Equal(t, "internal-secret", r.Header.Get("X-Voice-Package-Internal-Token"))
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(status)
		_, _ = w.Write(response)
	}))
	t.Cleanup(server.Close)
	channel := &model.Channel{Key: "adapter-key", BaseURL: &server.URL}
	previousResolver := voicePackageChannelResolver
	voicePackageChannelResolver = func(string) (*model.Channel, error) { return channel, nil }
	t.Cleanup(func() { voicePackageChannelResolver = previousResolver })
	t.Setenv("VOICE_PACKAGE_INTERNAL_TOKEN", "internal-secret")
	return key, channel, &captured
}

func voicePackageSpeechContext(key *model.VoicePackageKey, body string) (*gin.Context, *httptest.ResponseRecorder) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/voice-package/audio/speech", bytes.NewBufferString(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set(middleware.VoicePackageKeyIdKey, key.Id)
	c.Set(middleware.VoicePackageTeamIdKey, key.TeamId)
	c.Set(middleware.VoicePackageMemberIdKey, key.MemberId)
	c.Set(middleware.VoicePackageUserIdKey, key.UserId)
	return c, recorder
}

func TestVoicePackageSpeechReservesCharactersAndUsesOnlyTheTeamAccount(t *testing.T) {
	key, _, captured := setupVoicePackageSpeechTest(t, http.StatusOK, []byte("ID3-package"))
	c, recorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	c.Request.Header.Set("X-Request-ID", "speech-1")

	CreateVoicePackageSpeech(c)

	assert.Equal(t, http.StatusOK, recorder.Code)
	assert.Equal(t, "ID3-package", recorder.Body.String())
	assert.Equal(t, "2", recorder.Header().Get("X-Character-Count"))
	assert.Contains(t, string(*captured), `"team":"team-7"`)
	assert.Contains(t, string(*captured), `"key_id":"abcd1234"`)
	assert.Contains(t, string(*captured), `"voice":"upstream-voice"`)
	usage, err := model.VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	assert.Equal(t, 2, usage.CharsUsed)

	replay, replayRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	replay.Request.Header.Set("X-Request-ID", "speech-1")
	CreateVoicePackageSpeech(replay)
	assert.Equal(t, http.StatusConflict, replayRecorder.Code)
	usage, err = model.VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	assert.Equal(t, 2, usage.CharsUsed, "a completed request is never charged twice")
}

func TestVoicePackageSpeechReleasesCharactersOnDefinitiveFailure(t *testing.T) {
	key, _, _ := setupVoicePackageSpeechTest(t, http.StatusBadRequest, []byte(`{"error":{"message":"bad voice"}}`))
	for range 2 {
		c, recorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
		c.Request.Header.Set("X-Request-ID", "retryable-failure")
		CreateVoicePackageSpeech(c)
		assert.Equal(t, http.StatusBadRequest, recorder.Code)
	}
	usage, err := model.VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	assert.Zero(t, usage.CharsUsed)
}

func TestVoicePackageSpeechDoesNotResubmitAnUnknownOutcome(t *testing.T) {
	key, channel, _ := setupVoicePackageSpeechTest(t, http.StatusOK, nil)
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		if calls == 1 {
			w.Header().Set("X-TTS-Submit-Unknown", "1")
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write([]byte("ID3-package"))
	}))
	t.Cleanup(server.Close)
	channel.BaseURL = &server.URL

	first, firstRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	first.Request.Header.Set("X-Request-ID", "unknown-speech")
	CreateVoicePackageSpeech(first)
	assert.Equal(t, http.StatusGatewayTimeout, firstRecorder.Code)

	replay, replayRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	replay.Request.Header.Set("X-Request-ID", "unknown-speech")
	CreateVoicePackageSpeech(replay)
	assert.Equal(t, http.StatusGatewayTimeout, replayRecorder.Code)
	assert.Equal(t, 1, calls, "an unknown request is never submitted twice")
	usage, err := model.VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	assert.Equal(t, 2, usage.CharsUsed)

	next, nextRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	next.Request.Header.Set("X-Request-ID", "next-speech")
	CreateVoicePackageSpeech(next)
	assert.Equal(t, http.StatusOK, nextRecorder.Code)
	assert.Equal(t, 2, calls)
	usage, err = model.VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	assert.Equal(t, 4, usage.CharsUsed)
}

func TestVoicePackageSpeechKeepsReservationWhenRejectionCannotBeReleased(t *testing.T) {
	key, _, _ := setupVoicePackageSpeechTest(t, http.StatusBadRequest, []byte(`{"error":{"message":"bad voice"}}`))
	require.Equal(t, "sqlite", model.DB.Dialector.Name())
	require.NoError(t, model.DB.Exec(`CREATE TRIGGER fail_package_character_release
		BEFORE UPDATE OF chars_used ON voice_team_char_usages
		WHEN NEW.chars_used < OLD.chars_used
		BEGIN SELECT RAISE(FAIL, 'release failed'); END`).Error)

	first, firstRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	first.Request.Header.Set("X-Request-ID", "release-failure")
	CreateVoicePackageSpeech(first)
	assert.Equal(t, http.StatusBadGateway, firstRecorder.Code)

	usage, err := model.VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	assert.Equal(t, 2, usage.CharsUsed, "a failed release never silently refunds the reservation")
	var request model.VoicePackageSpeechRequest
	require.NoError(t, model.DB.Where("team_id = ? AND member_id = ? AND request_id = ?", key.TeamId, key.MemberId, "release-failure").First(&request).Error)
	assert.Equal(t, model.VoicePackageSpeechUnknown, request.Status)

	require.NoError(t, model.DB.Exec("DROP TRIGGER fail_package_character_release").Error)
	replay, replayRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	replay.Request.Header.Set("X-Request-ID", "release-failure")
	CreateVoicePackageSpeech(replay)
	assert.Equal(t, http.StatusGatewayTimeout, replayRecorder.Code, "an unreconciled rejection cannot be resubmitted")
}

func TestVoicePackageSpeechRejectsAnotherMembersPrivateVoice(t *testing.T) {
	key, _, captured := setupVoicePackageSpeechTest(t, http.StatusOK, []byte("ID3-package"))
	require.NoError(t, model.DB.Create(&model.UserVoice{
		UserId: 2, VoiceId: "other-voice", UpstreamVoiceId: "other-upstream", VoiceName: "Other",
		Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, Group: model.ElevenLabsCloneGroup, Visibility: model.VoiceVisibilityPrivate,
	}).Error)
	c, recorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"hello","voice":"other-voice"}`)

	CreateVoicePackageSpeech(c)

	assert.Equal(t, http.StatusBadRequest, recorder.Code)
	assert.Empty(t, *captured, "a foreign voice never reaches the adapter")
}

func TestVoicePackageSpeechRetriesIdenticalFailedInputAfterRenewal(t *testing.T) {
	key, channel, _ := setupVoicePackageSpeechTest(t, http.StatusBadRequest, []byte(`{"error":{"message":"bad voice"}}`))
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"message":"bad voice"}}`))
	}))
	t.Cleanup(server.Close)
	channel.BaseURL = &server.URL
	first, firstRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	first.Request.Header.Set("X-Request-ID", "retry-after-renewal")
	CreateVoicePackageSpeech(first)
	require.Equal(t, http.StatusBadRequest, firstRecorder.Code)

	now := common.GetTimestamp()
	renewal := &model.VoiceTeam{
		Id: 8, PlanId: 7, Size: 1, LeaderId: 1, InviteCode: "renewal7",
		Status: model.VoiceTeamStatusActive, KeyId: "abcd1234", PreviousTeamId: 7, RootTeamId: 7,
		StartTime: now - 60, EndTime: now + 3600,
	}
	require.NoError(t, model.DB.Create(renewal).Error)
	member := &model.VoiceTeamMember{TeamId: 8, UserId: 1, UserSubscriptionId: 88, CharsLimit: 60000, JoinedAt: now}
	require.NoError(t, model.DB.Create(member).Error)
	require.NoError(t, model.DB.Model(&model.VoiceTeam{}).Where("id = ?", 7).Updates(map[string]any{"status": model.VoiceTeamStatusExpired, "end_time": now - 1}).Error)
	require.NoError(t, model.DB.Model(&model.VoicePackageKey{}).Where("id = ?", key.Id).Updates(map[string]any{"team_id": 8, "member_id": member.Id}).Error)
	require.NoError(t, model.DB.First(key, key.Id).Error)

	replay, replayRecorder := voicePackageSpeechContext(key, `{"model":"eleven-v4","input":"你好","voice":"site-voice"}`)
	replay.Request.Header.Set("X-Request-ID", "retry-after-renewal")
	CreateVoicePackageSpeech(replay)
	assert.Equal(t, http.StatusBadRequest, replayRecorder.Code)
	assert.Equal(t, 2, calls, "identical definitive failures remain retryable in the next period")
}
