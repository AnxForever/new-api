package controller

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/model"
)

type voiceCatalogAdapter struct {
	server *httptest.Server
	hits   atomic.Int32
	body   atomic.Value
	status atomic.Int32
}

func newVoiceCatalogAdapter(t *testing.T) (*voiceCatalogAdapter, *model.Channel) {
	t.Helper()
	adapter := &voiceCatalogAdapter{}
	adapter.body.Store(`{"voices":[{"voice_id":"v1","status":"done"}]}`)
	adapter.status.Store(http.StatusOK)
	adapter.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			adapter.hits.Add(1)
		}
		w.WriteHeader(int(adapter.status.Load()))
		_, _ = w.Write([]byte(adapter.body.Load().(string)))
	}))
	t.Cleanup(adapter.server.Close)
	oldClient := voiceProxyClient
	voiceProxyClient = adapter.server.Client()
	oldFresh, oldStale, oldBusy := voiceCatalogFreshFor, voiceCatalogStaleFor, voiceCatalogBusyFreshFor
	t.Cleanup(func() {
		voiceProxyClient = oldClient
		voiceCatalogFreshFor, voiceCatalogStaleFor, voiceCatalogBusyFreshFor = oldFresh, oldStale, oldBusy
		invalidateVoiceCatalogCache()
	})
	invalidateVoiceCatalogCache()
	baseURL := adapter.server.URL
	return adapter, &model.Channel{Id: 9301, Key: "sk-test", BaseURL: &baseURL}
}

func waitForVoiceCatalogHits(t *testing.T, adapter *voiceCatalogAdapter, want int32) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for adapter.hits.Load() < want {
		if time.Now().After(deadline) {
			t.Fatalf("adapter hits = %d, want %d", adapter.hits.Load(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestVoiceCatalogCacheServesRepeatLoadsWithoutTheAdapter(t *testing.T) {
	adapter, channel := newVoiceCatalogAdapter(t)
	for i := 0; i < 3; i++ {
		status, payload, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices")
		if err != nil || status != http.StatusOK || string(payload) != adapter.body.Load().(string) {
			t.Fatalf("load %d: status=%d err=%v payload=%s", i, status, err, payload)
		}
	}
	if got := adapter.hits.Load(); got != 1 {
		t.Fatalf("adapter hits = %d, want 1", got)
	}
	// A different listing is a different copy.
	if _, _, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices/library?source=default"); err != nil {
		t.Fatal(err)
	}
	if got := adapter.hits.Load(); got != 2 {
		t.Fatalf("adapter hits = %d, want 2", got)
	}
}

func TestVoiceCatalogCacheAnswersAStaleCopyAndRefreshesBehindIt(t *testing.T) {
	adapter, channel := newVoiceCatalogAdapter(t)
	voiceCatalogFreshFor = 0
	if _, _, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices"); err != nil {
		t.Fatal(err)
	}
	adapter.body.Store(`{"voices":[{"voice_id":"v2","status":"done"}]}`)
	_, payload, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices")
	if err != nil {
		t.Fatal(err)
	}
	if string(payload) != `{"voices":[{"voice_id":"v1","status":"done"}]}` {
		t.Fatalf("stale load should answer the old copy at once, got %s", payload)
	}
	waitForVoiceCatalogHits(t, adapter, 2)
	voiceCatalogFreshFor = time.Hour
	deadline := time.Now().Add(2 * time.Second)
	for {
		_, payload, _ = cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices")
		if string(payload) == adapter.body.Load().(string) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("background refresh never replaced the copy: %s", payload)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestVoiceCatalogCacheIsClearedByAnyAdapterWrite(t *testing.T) {
	adapter, channel := newVoiceCatalogAdapter(t)
	if _, _, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := voiceAdapterRequest(context.Background(), channel, http.MethodDelete, "/v1/voices/v1", nil, ""); err != nil {
		t.Fatal(err)
	}
	adapter.body.Store(`{"voices":[]}`)
	_, payload, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices")
	if err != nil {
		t.Fatal(err)
	}
	if string(payload) != `{"voices":[]}` {
		t.Fatalf("a deleted voice must vanish on the next load, got %s", payload)
	}
	if got := adapter.hits.Load(); got != 2 {
		t.Fatalf("adapter hits = %d, want 2", got)
	}
}

func TestVoiceCatalogCacheNeverKeepsAFailure(t *testing.T) {
	adapter, channel := newVoiceCatalogAdapter(t)
	adapter.status.Store(http.StatusBadGateway)
	status, _, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices")
	if err != nil || status != http.StatusBadGateway {
		t.Fatalf("status=%d err=%v", status, err)
	}
	adapter.status.Store(http.StatusOK)
	status, _, err = cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices")
	if err != nil || status != http.StatusOK {
		t.Fatalf("status=%d err=%v", status, err)
	}
	if got := adapter.hits.Load(); got != 2 {
		t.Fatalf("adapter hits = %d, want 2", got)
	}
}

func TestVoiceCatalogCacheRechecksAProcessingCloneQuickly(t *testing.T) {
	adapter, channel := newVoiceCatalogAdapter(t)
	voiceCatalogBusyFreshFor = 0
	adapter.body.Store(`{"voices":[{"voice_id":"v1","source":"cloned","status":"processing"}]}`)
	if _, _, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := cachedVoiceAdapterGet(context.Background(), channel, "/v1/voices"); err != nil {
		t.Fatal(err)
	}
	// The 30-second window does not apply: the second load refreshes.
	waitForVoiceCatalogHits(t, adapter, 2)
}
