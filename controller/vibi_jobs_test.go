package controller

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestVibiTaskKindFromActionMapsOnlySupportedActions(t *testing.T) {
	cases := []struct {
		action string
		kind   string
		ok     bool
	}{
		{action: "tts", kind: "tts", ok: true},
		{action: "dialogue", kind: "dialogue", ok: true},
		{action: "stt", kind: "stt", ok: true},
		{action: "changer", kind: "changer", ok: true},
		{action: "voice-changer", kind: "changer", ok: true},
		{action: "dubbing", kind: "dubbing", ok: true},
		{action: "unknown", ok: false},
	}
	for _, tc := range cases {
		kind, ok := vibiTaskKindFromAction(tc.action)
		if kind != tc.kind || ok != tc.ok {
			t.Errorf("vibiTaskKindFromAction(%q) = (%q, %t); want (%q, %t)", tc.action, kind, ok, tc.kind, tc.ok)
		}
	}
}

func TestMakeVibiUserJobProjectsOnlyOwnerSafeResultFields(t *testing.T) {
	task := &model.Task{
		TaskID:     "gateway-public-task-id",
		Platform:   vibiJobPlatform,
		Action:     "stt",
		Status:     model.TaskStatusSuccess,
		Progress:   "100%",
		SubmitTime: 1_762_000_000,
		Quota:      128,
		Properties: model.Properties{UpstreamModelName: "scribe_v2"},
		Data: json.RawMessage(`{
			"text":"The transcription belongs to this task owner.",
			"text_truncated":true,
			"audio_present":true,
			"srt_present":true,
			"audio_url":"https://upstream.invalid/private-audio?token=vendor-secret",
			"task_id":"private-upstream-task-id",
			"api_key":"vendor-secret",
			"other":{"supplier_request":"vendor-secret"}
		}`),
		PrivateData: model.TaskPrivateData{
			Key:            "channel-secret",
			UpstreamTaskID: "private-upstream-task-id",
			ResultURL:      "https://upstream.invalid/private-audio?token=vendor-secret",
		},
	}

	job, ok := makeVibiUserJob(task)
	if !ok {
		t.Fatal("owned Vibi task should project")
	}
	if job.ID != "gateway-public-task-id" || job.TaskID != job.ID || job.Kind != "stt" || job.Status != "completed" || job.Progress != 100 || job.Result == nil || job.Result.Text == "" || !job.Result.TextTruncated || !job.Result.AudioPresent || !job.Result.SRTPresent {
		t.Fatalf("task public projection is incomplete: %+v", job)
	}
	encoded, err := json.Marshal(job)
	if err != nil {
		t.Fatal(err)
	}
	for _, private := range []string{"vendor-secret", "channel-secret", "private-upstream-task-id", "private-audio", "upstream.invalid"} {
		if bytes.Contains(encoded, []byte(private)) {
			t.Fatalf("public task projection leaked private supplier data %q: %s", private, encoded)
		}
	}
	assertJSON := string(encoded)
	if !strings.Contains(assertJSON, `"text_truncated":true`) {
		t.Fatalf("transcript truncation metadata was not projected: %s", assertJSON)
	}
	if strings.Contains(assertJSON, `"audio_url"`) || strings.Contains(assertJSON, `"srt_url"`) {
		t.Fatalf("signed artifact URLs must come from the owner-checked artifact endpoint: %s", assertJSON)
	}
}

func TestMakeVibiUserJobReadsSafeNestedTaskTranscript(t *testing.T) {
	stt := &model.Task{
		TaskID:   "public-stt",
		Platform: vibiJobPlatform,
		Action:   "stt",
		Status:   model.TaskStatusSuccess,
		Data:     json.RawMessage(`{"kind":"stt","result":{"text":"nested transcript","words":[{"text":"private"}]},"api_key":"never-copy"}`),
	}
	job, ok := makeVibiUserJob(stt)
	if !ok || job.Result == nil || job.Result.Text != "nested transcript" {
		t.Fatalf("STT nested transcript was not projected: %+v, %t", job, ok)
	}

	dialogue := &model.Task{
		TaskID:   "public-dialogue",
		Platform: vibiJobPlatform,
		Action:   "dialogue",
		Status:   model.TaskStatusSuccess,
		Data:     json.RawMessage(`{"kind":"dialogue","result":{"turns":[{"speaker_id":"speaker_1","text":"first"},{"speaker_id":"speaker_2","text":"second"}]},"audio_url":"https://supplier.invalid/private"}`),
	}
	job, ok = makeVibiUserJob(dialogue)
	if !ok || job.Result == nil || job.Result.Text != "speaker_1: first\nspeaker_2: second" {
		t.Fatalf("dialogue turns were not projected safely: %+v, %t", job, ok)
	}
}

func TestVibiDeletePathsUseOnlyValidatedTaskIdentifiers(t *testing.T) {
	for _, tc := range []struct {
		upstreamID string
		wantPath   string
	}{
		{upstreamID: "task_123", wantPath: "/v1/history/task_123"},
		{upstreamID: "bad/id"},
		{upstreamID: "", wantPath: ""},
	} {
		path := vibiUpstreamHistoryDeletePath("/v1/history/", tc.upstreamID)
		if path != tc.wantPath {
			t.Errorf("delete path for %q = %q; want %q", tc.upstreamID, path, tc.wantPath)
		}
	}
	if !vibiDubbingAdapterID.MatchString("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") {
		t.Fatal("valid adapter job id rejected")
	}
	if vibiDubbingAdapterID.MatchString("/../../private") {
		t.Fatal("unsafe adapter job id accepted")
	}
}

func TestPrivateVibiAdapterChannelMustBeExactLoopbackType61(t *testing.T) {
	t.Setenv(vibiAdapterBaseURLEnv, "http://127.0.0.1:8090")
	for _, tc := range []struct {
		name    string
		baseURL string
		key     string
		setting string
		want    bool
	}{
		{name: "valid loopback", baseURL: "http://127.0.0.1:8090", key: "internal-dummy", setting: `{"task_plugin_key":"vibi"}`, want: true},
		{name: "external host", baseURL: "http://example.invalid:8090", key: "internal-dummy", setting: `{"task_plugin_key":"vibi"}`},
		{name: "alternate loopback name", baseURL: "http://localhost:8090", key: "internal-dummy", setting: `{"task_plugin_key":"vibi"}`},
		{name: "path escape", baseURL: "http://127.0.0.1:8090/proxy", key: "internal-dummy", setting: `{"task_plugin_key":"vibi"}`},
		{name: "other plugin", baseURL: "http://127.0.0.1:8090", key: "internal-dummy", setting: `{"task_plugin_key":"other"}`},
		{name: "missing key", baseURL: "http://127.0.0.1:8090", setting: `{"task_plugin_key":"vibi"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := tc.baseURL
			setting := tc.setting
			channel := &model.Channel{Type: constant.ChannelTypeTaskPlugin, BaseURL: &base, Key: tc.key, Setting: &setting}
			if got := isPrivateVibiAdapterChannel(channel); got != tc.want {
				t.Errorf("isPrivateVibiAdapterChannel() = %t; want %t", got, tc.want)
			}
		})
	}
	t.Run("server-configured canary port", func(t *testing.T) {
		base := "http://127.0.0.1:18090"
		setting := `{"task_plugin_key":"vibi"}`
		t.Setenv(vibiAdapterBaseURLEnv, base)
		channel := &model.Channel{Type: constant.ChannelTypeTaskPlugin, BaseURL: &base, Key: "internal-dummy", Setting: &setting}
		if !isPrivateVibiAdapterChannel(channel) {
			t.Fatal("server-configured literal loopback adapter URL should be accepted")
		}
	})
}

func TestVibiDeleteOwnerTerminalAndPrivateAdapterChecks(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err = db.AutoMigrate(&model.Task{}, &model.Channel{}); err != nil {
		t.Fatal(err)
	}
	previousDB := model.DB
	model.DB = db
	t.Cleanup(func() {
		model.DB = previousDB
		_ = sqlDB.Close()
	})

	var requestPaths []string
	var authHeaders []string
	adapter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestPaths = append(requestPaths, r.URL.Path)
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		switch r.URL.Path {
		case "/v1/history/upstream-tts-123":
			w.WriteHeader(http.StatusNotFound)
		case "/v1/voice-jobs/dubbing/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa":
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer adapter.Close()
	t.Setenv(vibiAdapterBaseURLEnv, adapter.URL)
	oldClient := voiceProxyClient
	voiceProxyClient = adapter.Client()
	t.Cleanup(func() { voiceProxyClient = oldClient })

	baseURL := adapter.URL
	setting := `{"task_plugin_key":"vibi"}`
	channel := &model.Channel{
		Id: 711, Type: constant.ChannelTypeTaskPlugin, Key: "internal-dummy-key",
		BaseURL: &baseURL, Setting: &setting,
	}
	if err = db.Create(channel).Error; err != nil {
		t.Fatal(err)
	}
	ownerID := 88
	pluginSnapshot := &model.TaskExecutionSnapshot{TaskPlugin: &model.TaskPluginSnapshot{Key: "vibi"}}
	for _, task := range []*model.Task{
		{
			TaskID: "owner-tts-task", Platform: vibiJobPlatform, UserId: ownerID, ChannelId: channel.Id,
			Action: "tts", Status: model.TaskStatusSuccess,
			PrivateData: model.TaskPrivateData{UpstreamTaskID: "upstream-tts-123", Execution: pluginSnapshot},
		},
		{
			TaskID: "owner-dubbing-task", Platform: vibiJobPlatform, UserId: ownerID, ChannelId: channel.Id,
			Action: "dubbing", Status: model.TaskStatusSuccess,
			PrivateData: model.TaskPrivateData{
				UpstreamTaskID: "supplier-task-must-not-be-used", Execution: pluginSnapshot,
				PluginState: json.RawMessage(`{"dubbing_adapter_job_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`),
			},
		},
		{
			TaskID: "owner-pending-task", Platform: vibiJobPlatform, UserId: ownerID, ChannelId: channel.Id,
			Action: "tts", Status: model.TaskStatusInProgress,
			PrivateData: model.TaskPrivateData{UpstreamTaskID: "upstream-tts-123", Execution: pluginSnapshot},
		},
	} {
		if err = db.Create(task).Error; err != nil {
			t.Fatal(err)
		}
	}

	deleteAs := func(taskID string, userID int) *httptest.ResponseRecorder {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodDelete, "/api/user/voice-jobs/"+taskID, nil)
		c.Params = gin.Params{{Key: "task_id", Value: taskID}}
		c.Set("id", userID)
		DeleteVibiJob(c)
		return recorder
	}

	ttsResponse := deleteAs("owner-tts-task", ownerID)
	if ttsResponse.Code != http.StatusOK {
		t.Fatalf("terminal owned TTS task delete failed: code=%d body=%s", ttsResponse.Code, ttsResponse.Body.String())
	}
	dubbingResponse := deleteAs("owner-dubbing-task", ownerID)
	if dubbingResponse.Code != http.StatusOK {
		t.Fatalf("terminal owned dubbing delete failed: code=%d body=%s", dubbingResponse.Code, dubbingResponse.Body.String())
	}
	if strings.Join(requestPaths, ",") != "/v1/history/upstream-tts-123,/v1/voice-jobs/dubbing/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("unexpected private adapter paths: %v", requestPaths)
	}
	for i, header := range authHeaders {
		if header != "Bearer internal-dummy-key" {
			t.Fatalf("adapter request %d did not use the type-61 internal key", i)
		}
	}
	var remaining int64
	if err = db.Model(&model.Task{}).Where("task_id IN ?", []string{"owner-tts-task", "owner-dubbing-task"}).Count(&remaining).Error; err != nil || remaining != 0 {
		t.Fatalf("deleted tasks remain in local DB: count=%d err=%v", remaining, err)
	}

	wrongOwner := deleteAs("owner-pending-task", ownerID+1)
	if wrongOwner.Code != http.StatusNotFound || len(requestPaths) != 2 {
		t.Fatalf("wrong owner reached adapter: code=%d paths=%v body=%s", wrongOwner.Code, requestPaths, wrongOwner.Body.String())
	}
	stillPending := deleteAs("owner-pending-task", ownerID)
	if stillPending.Code != http.StatusConflict || len(requestPaths) != 2 {
		t.Fatalf("pending task reached adapter: code=%d paths=%v body=%s", stillPending.Code, requestPaths, stillPending.Body.String())
	}
	var pendingCount int64
	if err = db.Model(&model.Task{}).Where("task_id = ?", "owner-pending-task").Count(&pendingCount).Error; err != nil || pendingCount != 1 {
		t.Fatalf("pending task was removed: count=%d err=%v", pendingCount, err)
	}
}

func TestVibiJobPagingRejectsInvalidValuesBeforeDatabaseQuery(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, query := range []string{"?page=-1", "?page=1000001", "?page=nope", "?page_size=0", "?page_size=101", "?page_size=1x"} {
		writer := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(writer)
		c.Request = httptest.NewRequest("GET", "/api/user/voice-jobs/history"+query, nil)
		if _, _, ok := parseVibiJobPage(c); ok {
			t.Fatalf("vibiJobPaging(%q) must reject invalid paging input", query)
		}
		if writer.Code != 200 || !bytes.Contains(writer.Body.Bytes(), []byte("success")) {
			t.Fatalf("invalid paging input must use the dashboard error envelope: %q", writer.Body.String())
		}
	}
}

func TestVibiTaskStatusFilterRejectsUnsupportedState(t *testing.T) {
	for _, tc := range []struct {
		status string
		valid  bool
	}{
		{status: "", valid: true},
		{status: "success", valid: true},
		{status: "IN_PROGRESS", valid: true},
		{status: "retrying", valid: false},
		{status: "deleted", valid: false},
	} {
		if got := validVibiTaskStatusFilter(strings.ToUpper(tc.status)); got != tc.valid {
			t.Errorf("validVibiTaskStatusFilter(%q) = %t; want %t", tc.status, got, tc.valid)
		}
	}
}
