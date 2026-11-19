package controller

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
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
