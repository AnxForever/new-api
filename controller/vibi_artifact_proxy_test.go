package controller

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	relaychannel "github.com/QuantumNous/new-api/relay/channel"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/system_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestProxyVibiLoopbackArtifactsUseTaskBoundPaths(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousMemoryCache := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = false
	t.Cleanup(func() { common.MemoryCacheEnabled = previousMemoryCache })
	denyPrivateTaskMediaTestURLs(t)

	paths := make(chan string, 8)
	adapter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths <- r.URL.Path
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("vibi-local-audio"))
	}))
	defer adapter.Close()
	t.Setenv(vibiAdapterBaseURLEnv, adapter.URL)

	baseTask := setupGenericTaskTest(t)
	channel := bindVibiArtifactChannel(t, baseTask.ChannelId, adapter.URL)
	_ = channel

	adapterJobID := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	tasks := []struct {
		name     string
		task     *model.Task
		path     string
		wantBody string
	}{
		{
			name: "tts history audio",
			task: createVibiArtifactTask(t, baseTask.ChannelId, "tts", "upstream_tts_123", nil,
				map[string]any{"kind": "tts", "audio_present": true, "srt_present": true}),
			path:     "/v1/history/upstream_tts_123/audio",
			wantBody: "vibi-local-audio",
		},
		{
			name: "stt additional format",
			task: createVibiArtifactTask(t, baseTask.ChannelId, "stt", "upstream_stt_123", nil,
				map[string]any{"kind": "stt", "artifact_formats": []string{"srt", "txt", "html", "segmented_json"}}),
			path:     "/v1/voice-jobs/stt/upstream_stt_123/additional/srt",
			wantBody: "vibi-local-audio",
		},
		{
			name: "dubbing adapter job audio",
			task: createVibiArtifactTask(t, baseTask.ChannelId, "dubbing", "supplier_task_private", map[string]any{
				"dubbing_adapter_job_id": adapterJobID,
			}, map[string]any{"kind": "dubbing", "audio_present": true, "srt_present": true}),
			path:     "/v1/voice-jobs/dubbing/" + adapterJobID + "/audio",
			wantBody: "vibi-local-audio",
		},
	}

	for _, test := range tasks {
		t.Run(test.name, func(t *testing.T) {
			recorder, err := proxyVibiArtifactRequest(test.task, adapter.URL+test.path, http.MethodGet)
			require.NoError(t, err)
			assert.Equal(t, http.StatusOK, recorder.Code)
			assert.Equal(t, test.wantBody, recorder.Body.String())
			select {
			case got := <-paths:
				assert.Equal(t, test.path, got)
			default:
				t.Fatal("the local Vibi adapter did not receive the artifact request")
			}
		})
	}
}

func TestProxyVibiLoopbackArtifactExceptionRejectsForgedURLAndTask(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousMemoryCache := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = false
	t.Cleanup(func() { common.MemoryCacheEnabled = previousMemoryCache })
	denyPrivateTaskMediaTestURLs(t)

	var requests atomic.Int32
	adapter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		_, _ = w.Write([]byte("must-not-be-fetched"))
	}))
	defer adapter.Close()
	wrongPort := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		_, _ = w.Write([]byte("wrong-port"))
	}))
	defer wrongPort.Close()
	t.Setenv(vibiAdapterBaseURLEnv, adapter.URL)

	baseTask := setupGenericTaskTest(t)
	bindVibiArtifactChannel(t, baseTask.ChannelId, adapter.URL)
	task := createVibiArtifactTask(t, baseTask.ChannelId, "tts", "upstream_tts_123", nil,
		map[string]any{"kind": "tts", "audio_present": true})
	validPath := "/v1/history/upstream_tts_123/audio"

	forgedPlatform := *task
	forgedPlatform.Platform = constant.TaskPlatform("other-plugin")
	forgedSnapshot := *task
	forgedSnapshot.PrivateData = task.PrivateData
	forgedSnapshot.PrivateData.Execution = &model.TaskExecutionSnapshot{
		TaskPlugin: &model.TaskPluginSnapshot{Key: "other-plugin"},
	}

	tests := []struct {
		name string
		task *model.Task
		url  string
	}{
		{name: "wrong port", task: task, url: wrongPort.URL + validPath},
		{name: "wrong path", task: task, url: adapter.URL + "/v1/history/upstream_tts_123/private"},
		{name: "client-supplied upstream id", task: task, url: adapter.URL + "/v1/history/forged_upstream_id/audio"},
		{name: "query string", task: task, url: adapter.URL + validPath + "?source=forged"},
		{name: "wrong task platform", task: &forgedPlatform, url: adapter.URL + validPath},
		{name: "wrong task plugin snapshot", task: &forgedSnapshot, url: adapter.URL + validPath},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			recorder, err := proxyVibiArtifactRequest(test.task, test.url, http.MethodGet)
			var proxyErr *taskMediaProxyError
			require.ErrorAs(t, err, &proxyErr)
			assert.Equal(t, "artifact_request_rejected", proxyErr.code)
			assert.Equal(t, http.StatusBadGateway, recorder.Code)
		})
	}
	assert.Zero(t, requests.Load(), "invalid Vibi descriptors must not reach either loopback listener")
}

func TestVibiSTTLoopbackArtifactPathSupportsOnlyDeclaredFormats(t *testing.T) {
	task := &model.Task{
		TaskID: "vibi-artifact-stt-formats", Platform: constant.TaskPlatform("vibi"),
		Action: "stt", Status: model.TaskStatusSuccess,
		PrivateData: model.TaskPrivateData{
			UpstreamTaskID: "upstream_stt_123",
			Execution:      &model.TaskExecutionSnapshot{TaskPlugin: &model.TaskPluginSnapshot{Key: "vibi"}},
		},
	}
	task.SetData(map[string]any{
		"kind": "stt", "artifact_formats": []string{"srt", "txt", "html", "segmented_json"},
	})
	for _, format := range []string{"srt", "txt", "html", "segmented_json"} {
		path := "/v1/voice-jobs/stt/upstream_stt_123/additional/" + format
		assert.True(t, vibiTaskArtifactPathAllowed(task, path), "STT artifact %q should be task-bound", format)
	}
	for _, format := range []string{"pdf", "docx", "../../tts"} {
		path := "/v1/voice-jobs/stt/upstream_stt_123/additional/" + format
		assert.False(t, vibiTaskArtifactPathAllowed(task, path), "unsupported STT artifact %q must not pass", format)
	}
}

func TestProxyVibiLoopbackArtifactDoesNotFollowRedirects(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previousMemoryCache := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = false
	t.Cleanup(func() { common.MemoryCacheEnabled = previousMemoryCache })
	denyPrivateTaskMediaTestURLs(t)

	var destinationRequests atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		destinationRequests.Add(1)
		_, _ = w.Write([]byte("redirect-target"))
	}))
	defer destination.Close()
	adapter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusFound)
	}))
	defer adapter.Close()
	t.Setenv(vibiAdapterBaseURLEnv, adapter.URL)

	baseTask := setupGenericTaskTest(t)
	bindVibiArtifactChannel(t, baseTask.ChannelId, adapter.URL)
	task := createVibiArtifactTask(t, baseTask.ChannelId, "tts", "upstream_tts_123", nil,
		map[string]any{"kind": "tts", "audio_present": true})
	recorder, err := proxyVibiArtifactRequest(task, adapter.URL+"/v1/history/upstream_tts_123/audio", http.MethodGet)
	var proxyErr *taskMediaProxyError
	require.ErrorAs(t, err, &proxyErr)
	assert.Equal(t, "artifact_upstream_error", proxyErr.code)
	assert.Equal(t, http.StatusBadGateway, recorder.Code)
	assert.Zero(t, destinationRequests.Load(), "the local Vibi client must not follow redirects")
}

func denyPrivateTaskMediaTestURLs(t *testing.T) {
	t.Helper()
	fetch := system_setting.GetFetchSetting()
	previous := *fetch
	fetch.EnableSSRFProtection = true
	fetch.AllowPrivateIp = false
	fetch.AllowedPorts = []string{"80", "443"}
	service.InitHttpClient()
	t.Cleanup(func() {
		*fetch = previous
		service.InitHttpClient()
	})
}

func bindVibiArtifactChannel(t *testing.T, channelID int, adapterURL string) *model.Channel {
	t.Helper()
	channel, err := model.GetChannelById(channelID, true)
	require.NoError(t, err)
	setting := `{"task_plugin_key":"vibi"}`
	channel.Type = constant.ChannelTypeTaskPlugin
	channel.Key = "internal-dummy-key"
	channel.BaseURL = &adapterURL
	channel.Setting = &setting
	require.NoError(t, model.DB.Save(channel).Error)
	return channel
}

func createVibiArtifactTask(t *testing.T, channelID int, action, upstreamID string, pluginState, data map[string]any) *model.Task {
	t.Helper()
	task := &model.Task{
		TaskID:   "vibi-artifact-" + action + "-" + upstreamID,
		Platform: constant.TaskPlatform("vibi"), UserId: 7, ChannelId: channelID,
		Action: action, Status: model.TaskStatusSuccess, Progress: "100%",
		PrivateData: model.TaskPrivateData{
			UpstreamTaskID: upstreamID,
			Execution:      &model.TaskExecutionSnapshot{TaskPlugin: &model.TaskPluginSnapshot{Key: "vibi"}},
		},
	}
	if pluginState != nil {
		state, err := common.Marshal(pluginState)
		require.NoError(t, err)
		task.PrivateData.PluginState = state
	}
	task.SetData(data)
	require.NoError(t, model.DB.Create(task).Error)
	return task
}

func proxyVibiArtifactRequest(task *model.Task, rawURL, method string) (*httptest.ResponseRecorder, error) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(method, "http://gateway.example/api/task/"+task.TaskID+"/artifacts/audio/content", nil)
	err := proxyTaskMedia(c, task, &relaychannel.TaskContentRequest{URL: rawURL, Method: method})
	if err != nil {
		writeTaskMediaProxyError(c, err)
	}
	return recorder, err
}
