package controller_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/QuantumNous/new-api/relay"
	"github.com/QuantumNous/new-api/router"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestVibiNativeSTTSubmitPollProjectionArtifactAndOwnerBoundary(t *testing.T) {
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe is required for the real multipart WAV path")
	}
	gin.SetMode(gin.TestMode)

	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousMainDB, previousLogType := common.MainDatabaseType(), common.LogDatabaseType()
	previousSQLitePath, previousIsMaster := common.SQLitePath, common.IsMasterNode
	previousRedis, previousMemory := common.RedisEnabled, common.MemoryCacheEnabled
	previousBatch, previousLogConsume := common.BatchUpdateEnabled, common.LogConsumeEnabled
	previousDataExport, previousTaskEnabled := common.DataExportEnabled, common.TaskEnabled
	previousTaskPluginEnabled := constant.TaskPluginEnabled
	previousTaskQueryLimit := constant.TaskQueryLimit
	previousRegistryEnabled := jsplugin.DefaultRegistry.Enabled()
	previousTaskAdaptor := service.GetTaskAdaptorFunc
	previousPricing, err := common.Marshal(billing_setting.GetPluginBillingExprCopy())
	require.NoError(t, err)

	cacheDir := t.TempDir()
	common.SQLitePath = filepath.Join(cacheDir, "vibi-native-integration.db") + "?_pragma=busy_timeout(30000)&_pragma=journal_mode(WAL)&_txlock=immediate"
	common.IsMasterNode = false
	t.Setenv("SQL_DSN", "")
	t.Setenv("LOG_SQL_DSN", "")
	bootstrap, err := gorm.Open(sqlite.Open(common.SQLitePath), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, bootstrap.AutoMigrate(&model.Option{}))
	bootstrapSQL, err := bootstrap.DB()
	require.NoError(t, err)
	require.NoError(t, bootstrapSQL.Close())
	require.NoError(t, model.InitDB())
	require.NoError(t, model.InitLogDB())
	db := model.DB
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	require.NoError(t, db.AutoMigrate(
		&model.User{}, &model.Token{}, &model.Channel{}, &model.Ability{},
		&model.Task{}, &model.Log{}, &model.AuditLog{},
	))
	model.DB, model.LOG_DB = db, db
	common.RedisEnabled, common.MemoryCacheEnabled = false, false
	common.BatchUpdateEnabled = false
	common.LogConsumeEnabled = true
	common.DataExportEnabled = false
	common.TaskEnabled = true
	constant.TaskPluginEnabled = true
	constant.TaskQueryLimit = 100
	jsplugin.DefaultRegistry.SetEnabled(true)
	require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{
		billing_setting.PluginBillingExprOption: `{"vibi::vibi-stt":"tier(\"base\", u(\"credits\") * 0.000002)"}`,
	}))
	t.Setenv("TRUSTED_PROXIES", "none")
	// Credit budgets may legitimately exceed the host's generic count cap.
	t.Setenv("VIBI_STT_CREDITS_PER_SECOND", "20")
	t.Setenv("PASSWORD_LOGIN_ENCRYPTION_ENABLED", "false")
	t.Setenv("VIBI_ADAPTER_BASE_URL", "")
	t.Cleanup(func() {
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousMainDB, previousLogType)
		common.SQLitePath, common.IsMasterNode = previousSQLitePath, previousIsMaster
		common.RedisEnabled, common.MemoryCacheEnabled = previousRedis, previousMemory
		common.BatchUpdateEnabled, common.LogConsumeEnabled = previousBatch, previousLogConsume
		common.DataExportEnabled, common.TaskEnabled = previousDataExport, previousTaskEnabled
		constant.TaskPluginEnabled = previousTaskPluginEnabled
		constant.TaskQueryLimit = previousTaskQueryLimit
		jsplugin.DefaultRegistry.SetEnabled(previousRegistryEnabled)
		service.GetTaskAdaptorFunc = previousTaskAdaptor
		require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{
			billing_setting.PluginBillingExprOption: string(previousPricing),
		}))
		_ = sqlDB.Close()
	})

	const (
		ownerID          = 7001
		otherUserID      = 7002
		clientToken      = "nativevibiowner"
		otherClientToken = "nativevibiother"
		upstreamID       = "vibi_private_upstream_id_7f1c"
		privateAccountID = "vibi_private_account_uid_92a4"
		privateURL       = "https://private.invalid/vibi-output-url-31de"
	)
	const initialWallet = 1_000_000
	require.NoError(t, db.Create(&model.User{
		Id: ownerID, Username: "vibi-native-owner", Role: common.RoleCommonUser,
		Status: common.UserStatusEnabled, Group: "default", Quota: initialWallet, AffCode: "vibi-native-owner-aff",
		Setting: `{"billing_preference":"wallet_only"}`,
	}).Error)
	require.NoError(t, db.Create(&model.User{
		Id: otherUserID, Username: "vibi-native-other", Role: common.RoleCommonUser,
		Status: common.UserStatusEnabled, Group: "default", Quota: initialWallet, AffCode: "vibi-native-other-aff",
		Setting: `{"billing_preference":"wallet_only"}`,
	}).Error)
	for _, token := range []*model.Token{
		{UserId: ownerID, Key: clientToken, Status: common.TokenStatusEnabled, ExpiredTime: -1, UnlimitedQuota: true, Group: "default"},
		{UserId: otherUserID, Key: otherClientToken, Status: common.TokenStatusEnabled, ExpiredTime: -1, UnlimitedQuota: true, Group: "default"},
	} {
		require.NoError(t, db.Create(token).Error)
	}

	wav := makePCM16WAV(10)
	fullTranscript := strings.Repeat("spoken transcript word ", 900)
	words := make([]map[string]any, 450)
	for i := range words {
		words[i] = map[string]any{"start": float64(i) / 2, "end": float64(i+1) / 2, "text": "spoken"}
	}
	pollResponse := map[string]any{
		"task_id":          upstreamID,
		"user_id":          privateAccountID,
		"status":           "succeeded",
		"progress":         100,
		"credits_deducted": 1,
		"audio_url":        privateURL,
		"source_url":       privateURL,
		"result": map[string]any{
			"text":          fullTranscript,
			"language_code": "en",
			"words":         words,
			"audio_url":     privateURL,
			"additional_formats": []map[string]any{{
				"requested_format": "txt", "file_extension": "txt",
				"content": fullTranscript, "url": privateURL,
			}},
		},
	}
	var submitCount, pollCount, artifactCount atomic.Int32
	var multipartVerified atomic.Bool
	var adapterMu sync.Mutex
	var adapterPaths []string
	adapter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		adapterMu.Lock()
		adapterPaths = append(adapterPaths, r.Method+" "+r.URL.Path)
		adapterMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/speech-to-text":
			submitCount.Add(1)
			mediaType, params, parseErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if parseErr != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
				http.Error(w, "expected multipart upstream request", http.StatusBadRequest)
				return
			}
			form := multipart.NewReader(r.Body, params["boundary"])
			fileFound, languageField := false, ""
			for {
				part, nextErr := form.NextPart()
				if nextErr == io.EOF {
					break
				}
				if nextErr != nil {
					http.Error(w, "invalid adapter multipart", http.StatusBadRequest)
					return
				}
				value, readErr := io.ReadAll(part)
				_ = part.Close()
				if readErr != nil {
					http.Error(w, "cannot read adapter multipart", http.StatusBadRequest)
					return
				}
				switch part.FormName() {
				case "file":
					fileFound = bytes.Equal(value, wav)
				case "language_code":
					languageField = string(value)
				}
			}
			multipartVerified.Store(fileFound && languageField == "en")
			_ = json.NewEncoder(w).Encode(map[string]any{"task_id": upstreamID, "status": "submitted"})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/speech-to-text/"+upstreamID:
			pollCount.Add(1)
			_ = json.NewEncoder(w).Encode(pollResponse)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/voice-jobs/stt/"+upstreamID+"/additional/txt":
			artifactCount.Add(1)
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = io.WriteString(w, fullTranscript)
		default:
			http.NotFound(w, r)
		}
	}))
	defer adapter.Close()
	t.Setenv("VIBI_ADAPTER_BASE_URL", adapter.URL)
	service.InitHttpClient()

	baseURL := adapter.URL
	setting := `{"task_plugin_key":"vibi"}`
	channel := &model.Channel{
		Type: constant.ChannelTypeTaskPlugin, Name: "vibi-native-test", Key: "synthetic-vibi-channel-key",
		BaseURL: &baseURL, Setting: &setting, Status: common.ChannelStatusEnabled,
		Models: "vibi-stt", Group: "default",
	}
	require.NoError(t, db.Create(channel).Error)
	require.NoError(t, channel.UpdateAbilities(nil))

	engine := gin.New()
	router.SetTaskRouter(engine)
	dispatch := router.SetPluginRouter(engine)
	engine.NoRoute(dispatch)
	service.GetTaskAdaptorFunc = func(platform constant.TaskPlatform) service.TaskPollingAdaptor {
		return relay.GetTaskAdaptor(platform)
	}

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	require.NoError(t, writer.WriteField("model", "vibi-stt"))
	require.NoError(t, writer.WriteField("language_code", "en"))
	filePart, err := writer.CreateFormFile("file", "source.wav")
	require.NoError(t, err)
	_, err = filePart.Write(wav)
	require.NoError(t, err)
	require.NoError(t, writer.Close())

	submit := vibiHTTP(engine, http.MethodPost, "/vibi/v1/voice-jobs/stt", body.Bytes(), writer.FormDataContentType(), clientToken)
	require.Equal(t, http.StatusOK, submit.Code, submit.Body.String())
	var submitJSON map[string]any
	require.NoError(t, json.Unmarshal(submit.Body.Bytes(), &submitJSON))
	publicTaskID, ok := submitJSON["task_id"].(string)
	require.True(t, ok && publicTaskID != "")
	require.Equal(t, "NOT_START", submitJSON["status"])
	require.True(t, multipartVerified.Load(), "the real multipart WAV must arrive at the fake adapter as body.files")
	require.Equal(t, int32(1), submitCount.Load())

	stored := getVibiTask(t, db, ownerID, publicTaskID)
	require.Equal(t, constant.TaskPlatform("vibi"), stored.Platform)
	require.Equal(t, "stt", stored.Action)
	require.Equal(t, upstreamID, stored.PrivateData.UpstreamTaskID)
	reservedQuota := stored.Quota
	require.Equal(t, 200, reservedQuota, "ten seconds reserve 200 credits without a generic count cap")
	require.Positive(t, reservedQuota, "the verified 10-second WAV must reserve a positive wallet amount")
	require.NotContains(t, string(stored.Data), upstreamID)
	require.NotContains(t, string(stored.Data), privateAccountID)
	require.NotContains(t, string(stored.Data), privateURL)
	require.NotContains(t, string(stored.Data), `"user_id"`)
	var submittedUser model.User
	require.NoError(t, db.First(&submittedUser, ownerID).Error)
	require.Equal(t, initialWallet-reservedQuota, submittedUser.Quota, "wallet is debited by the bounded pre-consumption estimate")

	service.RunTaskPollingOnce(context.Background(), nil)
	stored = getVibiTask(t, db, ownerID, publicTaskID)
	require.Equal(t, model.TaskStatusSuccess, string(stored.Status))
	require.Positive(t, stored.Quota, "completed task retains the actual nonzero credit charge")
	require.Less(t, stored.Quota, reservedQuota, "credits_deducted=1 settles below the 10-second reservation")
	require.Less(t, len(stored.Data), 1<<20)
	var projected map[string]any
	require.NoError(t, json.Unmarshal(stored.Data, &projected))
	require.True(t, projected["text_truncated"].(bool))
	require.LessOrEqual(t, len(projected["text"].(string)), 16_000)
	require.LessOrEqual(t, len(projected["result"].(map[string]any)["words"].([]any)), 400)
	require.NotContains(t, string(stored.Data), upstreamID)
	require.NotContains(t, string(stored.Data), privateAccountID)
	require.NotContains(t, string(stored.Data), privateURL)
	require.NotContains(t, string(stored.Data), `"user_id"`)
	require.Equal(t, int32(1), pollCount.Load())
	var settledUser model.User
	require.NoError(t, db.First(&settledUser, ownerID).Error)
	require.Equal(t, initialWallet-stored.Quota, settledUser.Quota, "wallet is settled to the task's actual quota")
	var consumeLogs []model.Log
	require.NoError(t, db.Where("user_id = ? AND type = ?", ownerID, model.LogTypeConsume).Find(&consumeLogs).Error)
	require.Len(t, consumeLogs, 1)
	require.Equal(t, reservedQuota, consumeLogs[0].Quota)
	var refundLogs []model.Log
	require.NoError(t, db.Where("user_id = ? AND type = ?", ownerID, model.LogTypeRefund).Find(&refundLogs).Error)
	require.Len(t, refundLogs, 1)
	require.Equal(t, stored.Quota, consumeLogs[0].Quota-refundLogs[0].Quota,
		"the immutable reservation and refund ledger reconcile to the settled charge")

	nativeQuery := vibiHTTP(engine, http.MethodGet, "/vibi/v1/voice-jobs/stt/"+publicTaskID, nil, "", clientToken)
	require.Equal(t, http.StatusOK, nativeQuery.Code, nativeQuery.Body.String())
	require.NotContains(t, nativeQuery.Body.String(), upstreamID)
	require.NotContains(t, nativeQuery.Body.String(), privateAccountID)
	require.NotContains(t, nativeQuery.Body.String(), privateURL)
	require.NotContains(t, nativeQuery.Body.String(), `"user_id"`)
	var nativeJSON map[string]any
	require.NoError(t, json.Unmarshal(nativeQuery.Body.Bytes(), &nativeJSON))
	require.Equal(t, publicTaskID, nativeJSON["task_id"])

	artifactList := vibiHTTP(engine, http.MethodGet, "/v1/tasks/"+publicTaskID+"/artifacts", nil, "", clientToken)
	require.Equal(t, http.StatusOK, artifactList.Code, artifactList.Body.String())
	require.NotContains(t, artifactList.Body.String(), upstreamID)
	require.NotContains(t, artifactList.Body.String(), privateURL)
	var artifactJSON struct {
		Artifacts []struct {
			Key        string `json:"key"`
			ContentURL string `json:"content_url"`
		} `json:"artifacts"`
	}
	require.NoError(t, json.Unmarshal(artifactList.Body.Bytes(), &artifactJSON))
	require.NotEmpty(t, artifactJSON.Artifacts)
	var contentURL string
	for _, artifact := range artifactJSON.Artifacts {
		if artifact.Key == "txt" {
			contentURL = artifact.ContentURL
			break
		}
	}
	require.NotEmpty(t, contentURL, "the STT text artifact is listed through the host task route")
	download := vibiHTTP(engine, http.MethodGet, contentURL, nil, "", "")
	require.Equal(t, http.StatusOK, download.Code, download.Body.String())
	require.Equal(t, fullTranscript, download.Body.String(), "artifact download retrieves the full transcript from the trusted local adapter")
	require.Equal(t, int32(1), artifactCount.Load())

	t.Run("another user cannot observe the task", func(t *testing.T) {
		before := pollCount.Load()
		response := vibiHTTP(engine, http.MethodGet, "/vibi/v1/voice-jobs/stt/"+publicTaskID, nil, "", otherClientToken)
		require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())
		require.NotContains(t, response.Body.String(), upstreamID)
		require.Equal(t, before, pollCount.Load(), "foreign task lookup must not reach the adapter")
	})
}

func vibiHTTP(handler http.Handler, method, path string, body []byte, contentType, token string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, bytes.NewReader(body))
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	if token != "" {
		request.Header.Set("Authorization", "Bearer "+token)
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func makePCM16WAV(seconds int) []byte {
	const sampleRate = 8000
	const channels = 1
	const bitsPerSample = 16
	dataSize := seconds * sampleRate * channels * bitsPerSample / 8
	buffer := bytes.NewBuffer(make([]byte, 0, 44+dataSize))
	buffer.WriteString("RIFF")
	_ = binary.Write(buffer, binary.LittleEndian, uint32(36+dataSize))
	buffer.WriteString("WAVEfmt ")
	_ = binary.Write(buffer, binary.LittleEndian, uint32(16))
	_ = binary.Write(buffer, binary.LittleEndian, uint16(1))
	_ = binary.Write(buffer, binary.LittleEndian, uint16(channels))
	_ = binary.Write(buffer, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(buffer, binary.LittleEndian, uint32(sampleRate*channels*bitsPerSample/8))
	_ = binary.Write(buffer, binary.LittleEndian, uint16(channels*bitsPerSample/8))
	_ = binary.Write(buffer, binary.LittleEndian, uint16(bitsPerSample))
	buffer.WriteString("data")
	_ = binary.Write(buffer, binary.LittleEndian, uint32(dataSize))
	buffer.Write(make([]byte, dataSize))
	return buffer.Bytes()
}

func getVibiTask(t *testing.T, db *gorm.DB, ownerID int, taskID string) *model.Task {
	t.Helper()
	var task model.Task
	require.NoError(t, db.Where("user_id = ? AND task_id = ?", ownerID, taskID).First(&task).Error)
	return &task
}
