package controller

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBYOKUpstreamMessageIsActionable(t *testing.T) {
	cases := []struct {
		status  int
		payload string
		want    string
		notWant []string
	}{
		{401, `{"detail":"invalid api key"}`, "API Key 无效", []string{"invalid api key"}},
		{402, `{"detail":"quota exceeded"}`, "额度不足", nil},
		{403, `{"detail":"missing permission"}`, "没有语音合成的权限", nil},
		{429, `{"detail":"too many requests"}`, "请求太频繁", nil},
		{500, `{"detail":"boom"}`, "暂时不可用", nil},
		{400, `{"detail":"voice not found"}`, "音色", nil},
		{400, `{"detail":"model not supported"}`, "语音模型", nil},
		{422, `{"detail":"weird internal trace"}`, "拒绝了这次请求", []string{"weird internal trace"}},
	}
	for _, tc := range cases {
		got := byokUpstreamMessage(tc.status, []byte(tc.payload))
		if !strings.Contains(got, tc.want) {
			t.Fatalf("status %d: %q does not contain %q", tc.status, got, tc.want)
		}
		for _, forbidden := range tc.notWant {
			if strings.Contains(got, forbidden) {
				t.Fatalf("status %d: %q must not contain %q", tc.status, got, forbidden)
			}
		}
	}
}

func TestBYOKVoiceIDValidation(t *testing.T) {
	valid := []string{"21m00Tcm4TlvDq8ikWAM", "CYw3kZ02Hs0563khs1Fj"}
	for _, id := range valid {
		if !byokVoiceIDPattern.MatchString(id) {
			t.Fatalf("voice id %q should be accepted", id)
		}
	}
	invalid := []string{"", "../x", "short", "has space", "a/b", strings.Repeat("a", 65)}
	for _, id := range invalid {
		if byokVoiceIDPattern.MatchString(id) {
			t.Fatalf("voice id %q should be rejected", id)
		}
	}
}

func TestBYOKSpeechForwardsKeyAndStreamsAudio(t *testing.T) {
	var gotKey, gotQuery string
	var gotBody map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey = r.Header.Get("xi-api-key")
		gotQuery = r.URL.RawQuery
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("ID3fake-audio"))
	}))
	defer upstream.Close()
	previous := byokAPIBase
	byokAPIBase = upstream.URL
	defer func() { byokAPIBase = previous }()

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/speech/:voice_id", CreateBYOKSpeech)
	request := httptest.NewRequest(
		http.MethodPost,
		"/speech/21m00Tcm4TlvDq8ikWAM",
		strings.NewReader(`{"text":"你好","model_id":"eleven_multilingual_v2","voice_settings":{"stability":0.5}}`),
	)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-ElevenLabs-Key", strings.Repeat("k", 32))
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if recorder.Body.String() != "ID3fake-audio" {
		t.Fatalf("audio = %q", recorder.Body.String())
	}
	if gotKey != strings.Repeat("k", 32) {
		t.Fatalf("upstream key = %q", gotKey)
	}
	if !strings.Contains(gotQuery, "output_format=mp3_44100_128") {
		t.Fatalf("query = %q", gotQuery)
	}
	if gotBody["text"] != "你好" || gotBody["model_id"] != "eleven_multilingual_v2" {
		t.Fatalf("body = %#v", gotBody)
	}
}

func TestBYOKSpeechNeverEchoesTheKey(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"detail":"invalid api key sk_live_leakhope"}`))
	}))
	defer upstream.Close()
	previous := byokAPIBase
	byokAPIBase = upstream.URL
	defer func() { byokAPIBase = previous }()

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/speech/:voice_id", CreateBYOKSpeech)
	request := httptest.NewRequest(
		http.MethodPost,
		"/speech/21m00Tcm4TlvDq8ikWAM",
		strings.NewReader(`{"text":"hi","model_id":"eleven_multilingual_v2"}`),
	)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-ElevenLabs-Key", "sk_live_leakhope_0123456789")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	body := recorder.Body.String()
	if strings.Contains(body, "sk_live_leakhope") {
		t.Fatalf("response leaked the key: %q", body)
	}
	if !strings.Contains(body, "API Key 无效") {
		t.Fatalf("response = %q", body)
	}
}

func TestBYOKDialogueForwardsInputsAndStreamsAudio(t *testing.T) {
	var gotKey, gotPath, gotQuery string
	var gotBody struct {
		Inputs []struct {
			Text    string `json:"text"`
			VoiceID string `json:"voice_id"`
		} `json:"inputs"`
		ModelID string `json:"model_id"`
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey = r.Header.Get("xi-api-key")
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("dialogue-audio"))
	}))
	defer upstream.Close()
	previous := byokAPIBase
	byokAPIBase = upstream.URL
	defer func() { byokAPIBase = previous }()

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/dialogue", CreateBYOKDialogue)
	request := httptest.NewRequest(
		http.MethodPost,
		"/dialogue",
		strings.NewReader(`{"inputs":[{"text":"你好","voice_id":"21m00Tcm4TlvDq8ikWAM"},{"text":"嗨","voice_id":"CYw3kZ02Hs0563khs1Fj"}],"model_id":"eleven_v3"}`),
	)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-ElevenLabs-Key", strings.Repeat("k", 32))
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK || recorder.Body.String() != "dialogue-audio" {
		t.Fatalf("status = %d, body = %q", recorder.Code, recorder.Body.String())
	}
	if gotKey != strings.Repeat("k", 32) {
		t.Fatalf("upstream key = %q", gotKey)
	}
	if gotPath != "/v1/text-to-dialogue" || !strings.Contains(gotQuery, "output_format=mp3_44100_128") {
		t.Fatalf("path = %q, query = %q", gotPath, gotQuery)
	}
	if len(gotBody.Inputs) != 2 || gotBody.Inputs[0].Text != "你好" || gotBody.Inputs[1].VoiceID != "CYw3kZ02Hs0563khs1Fj" {
		t.Fatalf("body = %#v", gotBody)
	}
	if gotBody.ModelID != "eleven_v3" {
		t.Fatalf("model = %q", gotBody.ModelID)
	}
}

func TestBYOKDialogueRejectsOversizedInput(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/dialogue", CreateBYOKDialogue)

	inputs := make([]map[string]string, 0, 11)
	for index := 0; index < 11; index++ {
		inputs = append(inputs, map[string]string{
			"text": "hi", "voice_id": strings.Repeat(string(rune('A'+index)), 8),
		})
	}
	cases := []struct {
		name string
		body map[string]any
		want string
	}{
		{"no turns", map[string]any{"inputs": []any{}}, "至少一句"},
		{"too many voices", map[string]any{"inputs": inputs}, "10 个不同的音色"},
		{
			"too long",
			map[string]any{"inputs": []any{map[string]string{"text": strings.Repeat("字", 2001), "voice_id": "21m00Tcm4TlvDq8ikWAM"}}},
			"2000",
		},
		{
			"empty turn",
			map[string]any{"inputs": []any{map[string]string{"text": "  ", "voice_id": "21m00Tcm4TlvDq8ikWAM"}}},
			"有一段台词是空的",
		},
		{
			"bad voice",
			map[string]any{"inputs": []any{map[string]string{"text": "hi", "voice_id": "../x"}}},
			"音色还没有选好",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			encoded, _ := json.Marshal(tc.body)
			request := httptest.NewRequest(http.MethodPost, "/dialogue", strings.NewReader(string(encoded)))
			request.Header.Set("Content-Type", "application/json")
			request.Header.Set("X-ElevenLabs-Key", strings.Repeat("k", 32))
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, request)
			if !strings.Contains(recorder.Body.String(), tc.want) {
				t.Fatalf("body = %q, want %q", recorder.Body.String(), tc.want)
			}
		})
	}
}

func TestBYOKRealtimeRejectsMissingOrBadSubprotocolKey(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/realtime-stt", CreateBYOKRealtimeTranscription)

	cases := []struct {
		name     string
		protocol string
	}{
		{"no subprotocol", ""},
		{"short key", "elevenlabs-key.shortkey"},
		{"space inside key", "elevenlabs-key.abc defghijklmnopqrstuvwxyz"},
		{"wrong prefix", "openai-insecure-api-key." + strings.Repeat("k", 32)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, "/realtime-stt", nil)
			if tc.protocol != "" {
				request.Header.Set("Sec-WebSocket-Protocol", tc.protocol)
			}
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, request)
			require.NotEqual(t, "websocket", recorder.Header().Get("Upgrade"))
			assert.Contains(t, recorder.Body.String(), "Key")
		})
	}
}

func TestBYOKRealtimeRejectsInvalidOptions(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/realtime-stt", CreateBYOKRealtimeTranscription)

	cases := []struct {
		query string
		want  string
	}{
		{"model_id=scribe_v99", "不支持的实时转写模型"},
		{"language_code=english", "ISO-639"},
		{"commit_strategy=never", "commit_strategy"},
		{"keyterms=" + strings.Repeat("w", 51), "50"},
		{"diarize=sometimes", "布尔参数"},
	}
	for _, tc := range cases {
		t.Run(tc.query, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, "/realtime-stt?"+tc.query, nil)
			request.Header.Set("Sec-WebSocket-Protocol", "elevenlabs-key."+strings.Repeat("k", 32))
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, request)
			// Rejected before any upgrade or upstream dial happens.
			require.NotEqual(t, "websocket", recorder.Header().Get("Upgrade"))
			assert.Contains(t, recorder.Body.String(), tc.want)
		})
	}
}

func TestBYOKRealtimeRelaysFramesBetweenClientAndUpstream(t *testing.T) {
	upstreamClosed := make(chan struct{})
	var upstreamKey, upstreamPath, upstreamQuery string
	upstreamUpgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamKey = r.Header.Get("Xi-Api-Key")
		upstreamPath = r.URL.Path
		upstreamQuery = r.URL.RawQuery
		conn, err := upstreamUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"message_type":"session_started"}`)); err != nil {
			return
		}
		_, data, err := conn.ReadMessage()
		if err != nil {
			close(upstreamClosed)
			return
		}
		if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
			return
		}
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				close(upstreamClosed)
				return
			}
		}
	}))
	defer upstream.Close()
	previous := byokAPIBase
	byokAPIBase = upstream.URL
	defer func() { byokAPIBase = previous }()

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/realtime-stt", CreateBYOKRealtimeTranscription)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	server := &http.Server{Handler: router, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = server.Serve(listener) }()
	defer func() { _ = server.Shutdown(context.Background()) }()

	header := http.Header{}
	header.Set("Sec-WebSocket-Protocol", "elevenlabs-key."+strings.Repeat("k", 32))
	client, _, err := websocket.DefaultDialer.Dial(
		"ws://"+listener.Addr().String()+"/realtime-stt?model_id=scribe_v3_live&language_code=zh",
		header,
	)
	require.NoError(t, err)
	defer client.Close()

	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, message, err := client.ReadMessage()
	require.NoError(t, err)
	assert.Contains(t, string(message), "session_started")
	assert.Equal(t, strings.Repeat("k", 32), upstreamKey)
	assert.Equal(t, "/v1/speech-to-text/realtime", upstreamPath)
	assert.Contains(t, upstreamQuery, "model_id=scribe_v3_live")
	assert.Contains(t, upstreamQuery, "language_code=zh")
	assert.Contains(t, upstreamQuery, "audio_format=pcm_16000")

	chunk := []byte(`{"message_type":"input_audio_chunk","audio_base_64":"aGk=","commit":false,"sample_rate":16000}`)
	require.NoError(t, client.WriteMessage(websocket.TextMessage, chunk))
	_, message, err = client.ReadMessage()
	require.NoError(t, err)
	assert.Equal(t, string(chunk), string(message))

	// The client going away must close the upstream socket too.
	require.NoError(t, client.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
		time.Now().Add(time.Second),
	))
	select {
	case <-upstreamClosed:
	case <-time.After(5 * time.Second):
		t.Fatal("upstream socket was not closed after the client hung up")
	}
}
