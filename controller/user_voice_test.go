package controller

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestVoiceOwnershipAllowsOnlyOwnerOrAdministrator(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.UserVoice{}))
	require.NoError(t, model.CreateUserVoice(&model.UserVoice{UserId: 7, VoiceId: "owned-voice"}))
	for _, tc := range []struct {
		name    string
		user    int
		role    int
		voice   string
		allowed bool
	}{
		{"owner", 7, common.RoleCommonUser, "owned-voice", true},
		{"other user", 8, common.RoleCommonUser, "owned-voice", false},
		{"administrator", 8, common.RoleAdminUser, "owned-voice", true},
		{"untracked voice", 7, common.RoleCommonUser, "untracked-voice", false},
		{"administrator untracked voice", 8, common.RoleAdminUser, "untracked-voice", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Set("id", tc.user)
			c.Set("role", tc.role)
			err := authorizeOwnedVoice(c, tc.voice)
			if tc.allowed {
				assert.NoError(t, err)
			} else {
				assert.Error(t, err)
			}
		})
	}
}

func TestVoiceAdapterRequestUsesPrivateAuthenticationAndReturnsJSON(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "Bearer fixture-only-key", r.Header.Get("Authorization"))
		assert.Equal(t, "application/json", r.Header.Get("Accept"))
		assert.Equal(t, "/v1/voices", r.URL.Path)
		_, _ = w.Write([]byte(`{"voices":[]}`))
	}))
	t.Cleanup(upstream.Close)
	channel := &model.Channel{BaseURL: &upstream.URL, Key: "fixture-only-key"}
	status, body, err := voiceAdapterRequest(context.Background(), channel, http.MethodGet, "/v1/voices", nil, "")
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, status)
	assert.JSONEq(t, `{"voices":[]}`, string(body))
}

func TestVoiceAdapterRequestCancelsTheUpstreamWhenTheBrowserLeaves(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(cancelled)
	}))
	t.Cleanup(upstream.Close)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	channel := &model.Channel{BaseURL: &upstream.URL, Key: "fixture-only-key"}
	result := make(chan error, 1)
	go func() {
		_, _, err := voiceAdapterRequest(ctx, channel, http.MethodGet, "/v1/voices", nil, "")
		result <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream request did not start")
	}
	cancel()
	select {
	case err := <-result:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(5 * time.Second):
		t.Fatal("proxy ignored browser cancellation")
	}
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream request was not cancelled")
	}
}

func TestVoiceAdapterRequestNeverForwardsCredentialsThroughARedirect(t *testing.T) {
	var forwarded atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		forwarded.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(target.Close)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	t.Cleanup(upstream.Close)
	channel := &model.Channel{BaseURL: &upstream.URL, Key: "fixture-only-key"}
	status, _, err := voiceAdapterRequest(context.Background(), channel, http.MethodGet, "/v1/voices", nil, "")
	require.NoError(t, err)
	assert.Equal(t, http.StatusTemporaryRedirect, status)
	assert.False(t, forwarded.Load())
}
