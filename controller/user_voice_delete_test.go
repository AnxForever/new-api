package controller

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// deleteAdapter answers every request with the status and body chosen by the
// test and records the paths it was asked to delete.
type deleteAdapter struct {
	server *httptest.Server
	status atomic.Int32
	body   atomic.Value
	calls  atomic.Int32
	mu     sync.Mutex
	paths  []string
}

// setupDeleteUserVoiceTest wires a real channel + ability into an isolated
// SQLite database so resolveVoiceChannel finds the adapter, exactly as it would
// on a live site. model.InitDB runs because the shared SQL helpers (the quoted
// "group" column) are only initialized there.
func setupDeleteUserVoiceTest(t *testing.T, status int, body string) (*deleteAdapter, *gorm.DB) {
	t.Helper()

	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousType, previousLogType := common.MainDatabaseType(), common.LogDatabaseType()
	previousMaster, previousCache, previousRedis, previousSQLite := common.IsMasterNode, common.MemoryCacheEnabled, common.RedisEnabled, common.SQLitePath
	// Resolve the directory first so this cleanup runs after the pool closes;
	// t.Cleanup is LIFO and TempDir's own removal would otherwise come first.
	dir := t.TempDir()
	t.Cleanup(func() {
		if sqlDB, err := model.DB.DB(); err == nil {
			_ = sqlDB.Close()
		}
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousType, previousLogType)
		common.IsMasterNode, common.MemoryCacheEnabled, common.RedisEnabled, common.SQLitePath = previousMaster, previousCache, previousRedis, previousSQLite
	})

	t.Setenv("SQL_DSN", "")
	t.Setenv("LOG_SQL_DSN", "")
	common.IsMasterNode, common.MemoryCacheEnabled, common.RedisEnabled = false, false, false
	common.SQLitePath = filepath.Join(dir, "voice-delete.db")
	require.NoError(t, model.InitDB())
	db := model.DB
	model.LOG_DB = db
	require.NoError(t, db.AutoMigrate(&model.Channel{}, &model.Ability{}, &model.UserVoice{}))

	adapter := &deleteAdapter{}
	adapter.status.Store(int32(status))
	adapter.body.Store(body)
	adapter.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		adapter.calls.Add(1)
		adapter.mu.Lock()
		adapter.paths = append(adapter.paths, r.Method+" "+r.URL.Path)
		adapter.mu.Unlock()
		w.WriteHeader(int(adapter.status.Load()))
		_, _ = w.Write([]byte(adapter.body.Load().(string)))
	}))
	t.Cleanup(adapter.server.Close)

	oldClient := voiceProxyClient
	voiceProxyClient = adapter.server.Client()
	t.Cleanup(func() {
		voiceProxyClient = oldClient
		invalidateVoiceCatalogCache()
	})
	invalidateVoiceCatalogCache()

	baseURL := adapter.server.URL
	channel := &model.Channel{Name: "voice-test", Key: "adapter-key", BaseURL: &baseURL, Status: common.ChannelStatusEnabled, Group: "default"}
	require.NoError(t, db.Create(channel).Error)
	require.NoError(t, db.Create(&model.Ability{
		Group: "default", Model: "eleven-v4", ChannelId: channel.Id, Enabled: true,
	}).Error)
	return adapter, db
}

func callDeleteUserVoice(t *testing.T, userID int, voiceID string) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = httptest.NewRequest(http.MethodDelete, "/api/user/voices/"+voiceID+"?model=eleven-v4", nil)
	context.Params = gin.Params{{Key: "id", Value: voiceID}}
	context.Set("id", userID)
	context.Set("group", "default")
	DeleteUserVoice(context)
	return response
}

// A clone submission the adapter accepted but never materialized leaves a
// record with no upstream counterpart. Deleting it must clear the record: the
// user asked for "no such voice", and a 404 already means that end state holds
// upstream. Before this, the row stayed behind and the studio had no way to
// clear it.
func TestDeleteUserVoiceDropsTheRecordWhenUpstreamNeverHadTheVoice(t *testing.T) {
	for name, upstream := range map[string]struct {
		status int
		body   string
	}{
		"not found": {http.StatusNotFound, `{"error":{"message":"voice was not found"}}`},
		"gone with code 400": {http.StatusBadRequest, `{"detail":"voice does not exist"}`},
	} {
		t.Run(name, func(t *testing.T) {
			adapter, db := setupDeleteUserVoiceTest(t, upstream.status, upstream.body)
			require.NoError(t, db.Create(&model.UserVoice{
				UserId: 7, VoiceId: "orphan-clone", VoiceName: "克隆尝试可删", Status: "processing",
			}).Error)

			response := callDeleteUserVoice(t, 7, "orphan-clone")
			assert.Contains(t, response.Body.String(), `"success":true`, response.Body.String())
			assert.NotContains(t, response.Body.String(), "voice was not found", "upstream English must not reach the user")
			require.Equal(t, int32(1), adapter.calls.Load(), "the adapter still gets the delete first")
			assert.Equal(t, []string{"DELETE /v1/voices/orphan-clone"}, adapter.paths)

			record, err := model.GetUserVoiceByVoiceId("orphan-clone")
			require.NoError(t, err)
			assert.Nil(t, record, "the site record must go with the upstream voice")
		})
	}
}

// A real adapter failure is not a deletion: the voice may still be there, so
// the record stays and the user is told to retry.
func TestDeleteUserVoiceKeepsTheRecordWhenTheAdapterFails(t *testing.T) {
	adapter, db := setupDeleteUserVoiceTest(t, http.StatusInternalServerError, `{"error":{"message":"internal error"}}`)
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 7, VoiceId: "still-there", Status: model.VoiceStatusDone,
	}).Error)

	response := callDeleteUserVoice(t, 7, "still-there")
	assert.Contains(t, response.Body.String(), `"success":false`)
	assert.NotContains(t, response.Body.String(), "internal error", "upstream English must not reach the user")
	require.Equal(t, int32(1), adapter.calls.Load())

	record, err := model.GetUserVoiceByVoiceId("still-there")
	require.NoError(t, err)
	require.NotNil(t, record)
	assert.Equal(t, model.VoiceStatusDone, record.Status)
}

// Only the owner (or an admin) may delete a voice, and a 404 from the adapter
// must not let someone else clear another user's row.
func TestDeleteUserVoiceRefusesAnotherUsersVoice(t *testing.T) {
	adapter, db := setupDeleteUserVoiceTest(t, http.StatusNotFound, `{"error":{"message":"voice was not found"}}`)
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 8, VoiceId: "not-mine", Status: model.VoiceStatusDone,
	}).Error)

	response := callDeleteUserVoice(t, 7, "not-mine")
	assert.Contains(t, response.Body.String(), `"success":false`)
	assert.Equal(t, int32(0), adapter.calls.Load(), "the adapter must not be touched for someone else's voice")

	record, err := model.GetUserVoiceByVoiceId("not-mine")
	require.NoError(t, err)
	require.NotNil(t, record, "another user's record must survive the attempt")
}

func TestVoiceGoneUpstreamRecognisesTheAdapterWording(t *testing.T) {
	for _, payload := range []string{
		`{"error":{"message":"voice was not found"}}`,
		`{"detail":"Voice Not Found"}`,
		`{"message":"unknown voice id"}`,
		`{"error":"voice_not_found"}`,
		`{"detail":"the voice does not exist"}`,
	} {
		assert.True(t, voiceGoneUpstream([]byte(payload)), fmt.Sprintf("payload %s", payload))
	}
	for _, payload := range []string{
		``,
		`{"error":{"message":"internal error"}}`,
		`{"error":{"message":"insufficient credits"}}`,
		`{"error":{"message":"voice is still processing"}}`,
	} {
		assert.False(t, voiceGoneUpstream([]byte(payload)), fmt.Sprintf("payload %s", payload))
	}
}
