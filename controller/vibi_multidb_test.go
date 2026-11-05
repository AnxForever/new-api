package controller

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	mysqlDriver "github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5"
	gormmysql "gorm.io/driver/mysql"
	gormpostgres "gorm.io/driver/postgres"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"
)

// TestVibiMultiDB is an opt-in SQL contract test for the current Vibi job
// handlers and model helpers. It deliberately does not use the package's
// SQLite-only controller fixtures.
func TestVibiMultiDB(t *testing.T) {
	previousGinMode := gin.Mode()
	gin.SetMode(gin.TestMode)
	t.Cleanup(func() { gin.SetMode(previousGinMode) })

	driverName := strings.TrimSpace(os.Getenv("VIBI_TEST_DRIVER"))
	dsn := os.Getenv("VIBI_TEST_DSN")
	if driverName == "" && dsn == "" {
		t.Skip("set VIBI_TEST_DRIVER and VIBI_TEST_DSN to run the isolated SQL contract test")
	}
	if driverName == "" || dsn == "" {
		t.Fatal("both VIBI_TEST_DRIVER and VIBI_TEST_DSN are required")
	}

	db, databaseType := openVibiMultiDBTestDatabase(t, driverName, dsn)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal("could not obtain test database connection")
	}
	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousMainType, previousLogType := common.MainDatabaseType(), common.LogDatabaseType()
	previousRedis, previousMemoryCache := common.RedisEnabled, common.MemoryCacheEnabled
	model.DB, model.LOG_DB = db, db
	common.SetDatabaseTypes(databaseType, databaseType)
	common.RedisEnabled = false
	common.MemoryCacheEnabled = false
	t.Cleanup(func() {
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousMainType, previousLogType)
		common.RedisEnabled, common.MemoryCacheEnabled = previousRedis, previousMemoryCache
		_ = sqlDB.Close()
	})

	if err = db.AutoMigrate(&model.Task{}, &model.UserVoice{}, &model.Channel{}); err != nil {
		t.Fatalf("could not migrate isolated Vibi test tables: %v", err)
	}

	marker := fmt.Sprintf("%x", time.Now().UnixNano())
	ownerID, otherUserID := 781231, 781232
	ttsID := "vibi-md-" + marker + "-tts"
	pendingID := "vibi-md-" + marker + "-pending"
	unknownID := "vibi-md-" + marker + "-unknown"
	foreignID := "vibi-md-" + marker + "-foreign"
	casID := "vibi-md-" + marker + "-cas"
	voiceIDs := []string{
		"vibi-multi-" + marker + "-done",
		"vibi-multi-" + marker + "-processing",
		"vibi-multi-" + marker + "-foreign",
	}
	var channel *model.Channel
	t.Cleanup(func() {
		_ = db.Where("task_id IN ?", []string{ttsID, pendingID, unknownID, foreignID, casID}).Delete(&model.Task{}).Error
		_ = db.Where("voice_id IN ?", voiceIDs).Delete(&model.UserVoice{}).Error
		if channel.Id > 0 {
			_ = db.Where("id = ?", channel.Id).Delete(&model.Channel{}).Error
		}
	})
	channel = &model.Channel{
		Type: constant.ChannelTypeTaskPlugin, Key: "synthetic-vibi-test-key",
		Name:    "vibi-multidb-test-" + marker,
		BaseURL: nil,
		Setting: stringPointer(`{"task_plugin_key":"vibi"}`),
	}
	var adapterCalls []string
	var adapterHeaders []string
	var adapterMu sync.Mutex
	adapter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		adapterMu.Lock()
		adapterCalls = append(adapterCalls, r.URL.Path)
		adapterHeaders = append(adapterHeaders, r.Header.Get("Authorization"))
		adapterMu.Unlock()
		if r.URL.Path != "/v1/history/upstream-"+marker || r.Header.Get("Authorization") != "Bearer synthetic-vibi-test-key" {
			http.Error(w, "unexpected synthetic adapter request", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer adapter.Close()
	channel.BaseURL = stringPointer(adapter.URL)
	if err = db.Create(channel).Error; err != nil {
		t.Fatalf("could not create synthetic adapter channel: %v", err)
	}
	t.Setenv(vibiAdapterBaseURLEnv, adapter.URL)
	previousVoiceClient := voiceProxyClient
	voiceProxyClient = adapter.Client()
	t.Cleanup(func() { voiceProxyClient = previousVoiceClient })

	pluginSnapshot := &model.TaskExecutionSnapshot{TaskPlugin: &model.TaskPluginSnapshot{Key: "vibi"}}
	tasks := []*model.Task{
		{
			TaskID: ttsID, Platform: vibiJobPlatform, UserId: ownerID, ChannelId: channel.Id,
			Action: "tts", Status: model.TaskStatusSuccess, Progress: "100%", Quota: 17,
			Properties: model.Properties{UpstreamModelName: "v4"},
			PrivateData: model.TaskPrivateData{
				Key: "private-key-" + marker, UpstreamTaskID: "upstream-" + marker,
				ResultURL: "https://private.invalid/" + marker,
				Execution: pluginSnapshot,
			},
			Data: json.RawMessage(fmt.Sprintf(`{"kind":"tts","text":"safe result","url":"https://private.invalid/%s","upstream_task_id":"private-upstream-%s","api_key":"private-key-%s"}`, marker, marker, marker)),
		},
		{
			TaskID: pendingID, Platform: vibiJobPlatform, UserId: ownerID, ChannelId: channel.Id,
			Action: "tts", Status: model.TaskStatusInProgress, Progress: "24%",
			PrivateData: model.TaskPrivateData{UpstreamTaskID: "pending-" + marker, Execution: pluginSnapshot},
		},
		{
			TaskID: unknownID, Platform: vibiJobPlatform, UserId: ownerID, ChannelId: channel.Id,
			Action: "tts", Status: model.TaskStatusUnknown, Progress: "0%",
			PrivateData: model.TaskPrivateData{UpstreamTaskID: "unknown-" + marker, Execution: pluginSnapshot},
		},
		{
			TaskID: foreignID, Platform: vibiJobPlatform, UserId: otherUserID, ChannelId: channel.Id,
			Action: "tts", Status: model.TaskStatusSuccess, Progress: "100%",
			PrivateData: model.TaskPrivateData{UpstreamTaskID: "foreign-" + marker, Execution: pluginSnapshot},
		},
		{
			TaskID: casID, Platform: vibiJobPlatform, UserId: ownerID, ChannelId: channel.Id,
			Action: "stt", Status: model.TaskStatusSubmitted, Progress: "10%",
			PrivateData: model.TaskPrivateData{PluginState: json.RawMessage(`{"step":"submitted","adapter_private":"before"}`)},
		},
	}
	for _, task := range tasks {
		if err = db.Create(task).Error; err != nil {
			t.Fatalf("could not create synthetic task fixture: %v", err)
		}
	}
	if err = db.Create(&[]model.UserVoice{
		{UserId: ownerID, VoiceId: voiceIDs[0], VoiceName: "owner done", Status: "done", Visibility: model.VoiceVisibilityPrivate, CreatedAt: 100},
		{UserId: ownerID, VoiceId: voiceIDs[1], VoiceName: "owner processing", Status: "processing", Visibility: model.VoiceVisibilityPrivate, CreatedAt: 200},
		{UserId: otherUserID, VoiceId: voiceIDs[2], VoiceName: "other private", Status: "done", Visibility: model.VoiceVisibilityPrivate, CreatedAt: 300},
	}).Error; err != nil {
		t.Fatalf("could not create synthetic voice fixtures: %v", err)
	}
	t.Run("owner-scoped handlers and safe DTO", func(t *testing.T) {
		listed := callVibiHandler(VibiJobList, http.MethodGet, "/api/user/voice-jobs?kind=tts&page_size=20", ownerID, "")
		if listed.Code != http.StatusOK {
			t.Fatalf("list status = %d", listed.Code)
		}
		var listBody struct {
			Success bool `json:"success"`
			Data    struct {
				Tasks []json.RawMessage `json:"tasks"`
				Total int               `json:"total"`
			} `json:"data"`
		}
		if err := json.Unmarshal(listed.Body.Bytes(), &listBody); err != nil || !listBody.Success {
			t.Fatalf("list did not return the expected JSON envelope")
		}
		if len(listBody.Data.Tasks) != 3 || listBody.Data.Total != 3 {
			t.Fatalf("owner list returned tasks=%d total=%d; want 3/3", len(listBody.Data.Tasks), listBody.Data.Total)
		}
		assertVibiResponseRedactsPrivateMarkers(t, listed.Body.String(), marker)

		detail := callVibiHandler(VibiJobDetail, http.MethodGet, "/api/user/voice-jobs/"+ttsID, ownerID, ttsID)
		if detail.Code != http.StatusOK {
			t.Fatalf("owned detail status = %d", detail.Code)
		}
		assertVibiResponseRedactsPrivateMarkers(t, detail.Body.String(), marker)
		foreignDetail := callVibiHandler(VibiJobDetail, http.MethodGet, "/api/user/voice-jobs/"+foreignID, ownerID, foreignID)
		if foreignDetail.Code != http.StatusNotFound {
			t.Fatalf("cross-user detail status = %d; want 404", foreignDetail.Code)
		}
	})

	t.Run("delete is owner and terminal scoped", func(t *testing.T) {
		deleted := callVibiHandler(DeleteVibiJob, http.MethodDelete, "/api/user/voice-jobs/"+ttsID, ownerID, ttsID)
		if deleted.Code != http.StatusOK {
			t.Fatalf("owned terminal delete status = %d", deleted.Code)
		}
		if _, exists, err := model.GetByTaskId(ownerID, ttsID); err != nil || exists {
			t.Fatalf("deleted local task remains or query failed")
		}
		for _, testCase := range []struct {
			id   string
			user int
			want int
		}{
			{id: foreignID, user: ownerID, want: http.StatusNotFound},
			{id: pendingID, user: ownerID, want: http.StatusConflict},
			{id: unknownID, user: ownerID, want: http.StatusConflict},
		} {
			response := callVibiHandler(DeleteVibiJob, http.MethodDelete, "/api/user/voice-jobs/"+testCase.id, testCase.user, testCase.id)
			if response.Code != testCase.want {
				t.Fatalf("delete %s status = %d; want %d", testCase.id, response.Code, testCase.want)
			}
		}
		adapterMu.Lock()
		defer adapterMu.Unlock()
		if len(adapterCalls) != 1 || adapterCalls[0] != "/v1/history/upstream-"+marker {
			t.Fatalf("unexpected adapter calls: %v", adapterCalls)
		}
		if len(adapterHeaders) != 1 || adapterHeaders[0] != "Bearer synthetic-vibi-test-key" {
			t.Fatal("delete did not use the synthetic type-61 channel key")
		}
	})

	t.Run("private plugin state and task status CAS", func(t *testing.T) {
		stored, exists, err := model.GetByTaskId(ownerID, casID)
		if err != nil || !exists || !vibiJSONEqual(stored.PrivateData.PluginState, `{"step":"submitted","adapter_private":"before"}`) {
			t.Fatal("Task private PluginState was not read back from this SQL engine")
		}
		stale := *stored
		stored.Status = model.TaskStatusSuccess
		stored.PrivateData.PluginState = json.RawMessage(`{"step":"done","adapter_private":"after"}`)
		won, err := stored.UpdateWithStatus(model.TaskStatusSubmitted)
		if err != nil || !won {
			t.Fatal("Task status CAS did not persist a matching transition")
		}
		stale.Status = model.TaskStatusFailure
		stale.PrivateData.PluginState = json.RawMessage(`{"step":"stale"}`)
		won, err = stale.UpdateWithStatus(model.TaskStatusSubmitted)
		if err != nil || won {
			t.Fatal("stale Task status CAS unexpectedly overwrote the winner")
		}
		stored, exists, err = model.GetByTaskId(ownerID, casID)
		if err != nil || !exists || stored.Status != model.TaskStatusSuccess || !vibiJSONEqual(stored.PrivateData.PluginState, `{"step":"done","adapter_private":"after"}`) {
			t.Fatal("Task CAS winner or private PluginState was not preserved")
		}
	})

	t.Run("voice ownership alias and state persistence", func(t *testing.T) {
		resolved, err := model.ResolveUserVoiceForSpeech(ownerID, "my-clone~s~speed_0.8", false)
		if err != nil || resolved != voiceIDs[0] {
			t.Fatalf("my-clone alias did not select newest completed owned voice")
		}
		resolved, err = model.ResolveUserVoiceForSpeech(ownerID, voiceIDs[0], false)
		if err != nil || resolved != voiceIDs[0] {
			t.Fatal("owner could not resolve private voice")
		}
		if _, err = model.ResolveUserVoiceForSpeech(ownerID, voiceIDs[2], false); err != model.ErrUserVoiceForbidden {
			t.Fatal("cross-user private voice was not rejected")
		}
		if _, err = model.ResolveUserVoiceForSpeech(ownerID, voiceIDs[1], false); err != model.ErrUserVoiceNotReady {
			t.Fatal("processing voice was not rejected")
		}
		if _, err = model.ResolveUserVoiceForSpeech(ownerID+10, "my-clone", false); err != model.ErrNoUsableUserClone {
			t.Fatal("missing clone alias did not return the expected error")
		}
		if err = model.UpdateUserVoiceStatus(voiceIDs[1], "done"); err != nil {
			t.Fatal("could not persist voice status update")
		}
		if err = model.UpdateUserVoiceVisibility(voiceIDs[0], model.VoiceVisibilityPublic); err != nil {
			t.Fatal("could not persist voice visibility update")
		}
		resolved, err = model.ResolveUserVoiceForSpeech(otherUserID, voiceIDs[0], false)
		if err != nil || resolved != voiceIDs[0] {
			t.Fatal("public visibility update was not honored")
		}
		if err = model.UpdateUserVoiceVisibility(voiceIDs[0], model.VoiceVisibilityPrivate); err != nil {
			t.Fatal("could not persist private visibility update")
		}
		if _, err = model.ResolveUserVoiceForSpeech(otherUserID, voiceIDs[0], false); err != model.ErrUserVoiceForbidden {
			t.Fatal("private visibility update was not honored")
		}
		storedVoice, err := model.GetUserVoiceByVoiceId(voiceIDs[1])
		if err != nil || storedVoice == nil || storedVoice.Status != "done" {
			t.Fatal("UserVoice status update was not read back")
		}
	})

	t.Run("async voice guard rejects forged mappings before submission", func(t *testing.T) {
		pinned := &jsplugin.LoadedPlugin{Meta: jsplugin.Meta{Key: "vibi"}}
		invoke := func(voice string) *httptest.ResponseRecorder {
			router := gin.New()
			router.Use(middleware.BodyStorageCleanup())
			router.POST("/vibi/v1/voice-jobs/tts", func(c *gin.Context) {
				c.Set("id", ownerID)
				c.Set("role", common.RoleCommonUser)
				c.Set(jsplugin.ContextKeyPinnedRoute, jsplugin.PinnedRoute{Plugin: pinned})
				c.Next()
			}, middleware.VibiMediaProbe(), func(c *gin.Context) {
				c.JSON(http.StatusOK, gin.H{"resolved": c.GetHeader("X-NewApi-Vibi-Resolved-Voices"), "forged_duration": c.GetHeader("X-NewApi-Vibi-Media-Verified")})
			})
			body, _ := json.Marshal(map[string]string{"voice_id": voice})
			request := httptest.NewRequest(http.MethodPost, "/vibi/v1/voice-jobs/tts", strings.NewReader(string(body)))
			request.Header.Set("Content-Type", "application/json")
			request.Header.Set("X-NewApi-Vibi-Resolved-Voices", `{"my-clone":"a-forged-private-voice"}`)
			request.Header.Set("X-NewApi-Vibi-Media-Verified", "1")
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)
			return response
		}
		if response := invoke(voiceIDs[2]); response.Code != http.StatusForbidden {
			t.Fatalf("foreign private voice request was not rejected: %d", response.Code)
		}
		response := invoke("my-clone")
		if response.Code != http.StatusOK || strings.Contains(response.Body.String(), "a-forged-private-voice") {
			t.Fatalf("owned clone alias was not safely resolved: %d", response.Code)
		}
		var payload map[string]string
		if json.Unmarshal(response.Body.Bytes(), &payload) != nil || payload["forged_duration"] != "" {
			t.Fatal("caller-controlled media verification was retained")
		}
		var mapping map[string]string
		if json.Unmarshal([]byte(payload["resolved"]), &mapping) != nil || mapping["my-clone"] == "" {
			t.Fatal("server-owned clone mapping was missing")
		}
	})
}

func openVibiMultiDBTestDatabase(t *testing.T, driverName string, dsn string) (*gorm.DB, common.DatabaseType) {
	t.Helper()
	gormConfig := &gorm.Config{Logger: gormlogger.Default.LogMode(gormlogger.Silent)}
	switch driverName {
	case "sqlite":
		if dsn != "temp" {
			t.Fatal("SQLite Vibi test DSN must be the literal temp sentinel")
		}
		tempDir := t.TempDir()
		if !strings.EqualFold(filepath.VolumeName(tempDir), `D:`) {
			t.Fatal("SQLite test database temp directory is not on D drive")
		}
		databasePath := filepath.Join(tempDir, "vibi-multidb.sqlite")
		db, err := gorm.Open(sqlite.Open(databasePath), gormConfig)
		if err != nil {
			t.Fatal("could not open isolated SQLite test database")
		}
		return db, common.DatabaseTypeSQLite
	case "mysql":
		parsed, err := mysqlDriver.ParseDSN(dsn)
		if err != nil || parsed.Net != "tcp" || parsed.DBName != "newapi_upstream_test" || parsed.User != "newapi_upstream_test" {
			t.Fatal("MySQL DSN is not the dedicated test account and database")
		}
		host, port, err := net.SplitHostPort(parsed.Addr)
		if err != nil || !isVibiTestLoopbackHost(host) || port != "53309" {
			t.Fatal("MySQL DSN must target loopback port 53309")
		}
		db, err := gorm.Open(gormmysql.Open(dsn), gormConfig)
		if err != nil {
			t.Fatal("could not open dedicated MySQL test database")
		}
		if !pingVibiMultiDB(t, db) {
			t.Fatal("dedicated MySQL test database did not answer Ping")
		}
		return db, common.DatabaseTypeMySQL
	case "postgres":
		parsed, err := pgx.ParseConfig(dsn)
		if err != nil || parsed.Database != "newapi_upstream_test" || parsed.User != "newapi_upstream_test" || !isVibiTestLoopbackHost(parsed.Host) || parsed.Port != 55435 {
			t.Fatal("PostgreSQL DSN is not the dedicated loopback test account and database")
		}
		db, err := gorm.Open(gormpostgres.Open(dsn), gormConfig)
		if err != nil {
			t.Fatal("could not open dedicated PostgreSQL test database")
		}
		if !pingVibiMultiDB(t, db) {
			t.Fatal("dedicated PostgreSQL test database did not answer Ping")
		}
		return db, common.DatabaseTypePostgreSQL
	default:
		t.Fatal("VIBI_TEST_DRIVER must be exactly sqlite, mysql, or postgres")
		return nil, ""
	}
}

func pingVibiMultiDB(t *testing.T, db *gorm.DB) bool {
	t.Helper()
	sqlDB, err := db.DB()
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return sqlDB.PingContext(ctx) == nil
}

func isVibiTestLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func callVibiHandler(handler gin.HandlerFunc, method string, path string, userID int, taskID string) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = httptest.NewRequest(method, path, nil)
	context.Params = gin.Params{{Key: "task_id", Value: taskID}}
	context.Set("id", userID)
	handler(context)
	return response
}

func assertVibiResponseRedactsPrivateMarkers(t *testing.T, body string, marker string) {
	t.Helper()
	for _, privateValue := range []string{
		"private-key-" + marker,
		"upstream-" + marker,
		"private.invalid/" + marker,
		"private-upstream-" + marker,
		"api_key",
	} {
		if strings.Contains(body, privateValue) {
			t.Fatalf("public Vibi response leaked private task marker %q", privateValue)
		}
	}
}

func stringPointer(value string) *string {
	return &value
}

func vibiJSONEqual(got json.RawMessage, want string) bool {
	var gotValue any
	var wantValue any
	if json.Unmarshal(got, &gotValue) != nil || json.Unmarshal([]byte(want), &wantValue) != nil {
		return false
	}
	return reflect.DeepEqual(gotValue, wantValue)
}
