package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

var testAudio = []byte("ID3fake-mp3-bytes")

type fakeVibi struct {
	server       *httptest.Server
	submitStatus int
	taskStatus   string
	audioType    string
	lastModel    string
	lastText     string
	polls        atomic.Int32
}

func newFakeVibi(t *testing.T, taskStatus string) *fakeVibi {
	t.Helper()
	fake := &fakeVibi{submitStatus: http.StatusAccepted, taskStatus: taskStatus, audioType: "audio/mpeg"}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/text-to-speech/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("xi-api-key") != "test-key" {
			t.Errorf("missing upstream key header")
		}
		var body struct {
			Text     string `json:"text"`
			ModelID  string `json:"model_id"`
			Provider string `json:"provider"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode submit: %v", err)
		}
		fake.lastModel, fake.lastText = body.ModelID, body.Text
		w.WriteHeader(fake.submitStatus)
		_, _ = w.Write([]byte(`{"id":"task-1","status":"pending"}`))
	})
	mux.HandleFunc("/v1/history/task-1", func(w http.ResponseWriter, _ *http.Request) {
		fake.polls.Add(1)
		payload := map[string]any{"status": fake.taskStatus, "credits_deducted": 2}
		if fake.taskStatus == "completed" {
			payload["result"] = map[string]any{"audio_url": fake.server.URL + "/audio/task-1.mp3"}
		}
		if fake.taskStatus == "failed" {
			payload["error"] = "upstream rejected voice"
		}
		_ = json.NewEncoder(w).Encode(payload)
	})
	mux.HandleFunc("/audio/task-1.mp3", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", fake.audioType)
		_, _ = w.Write(testAudio)
	})
	fake.server = httptest.NewServer(mux)
	t.Cleanup(fake.server.Close)
	return fake
}

func newTestServer(fake *fakeVibi) *server {
	return &server{
		cfg: config{
			baseURL:      fake.server.URL,
			apiKey:       "test-key",
			defaultVoice: "default-voice",
			language:     "zh",
			pollInterval: 5 * time.Millisecond,
			pollTimeout:  300 * time.Millisecond,
			requestWait:  2 * time.Second,
		},
		client: &http.Client{Timeout: 2 * time.Second},
	}
}

func postSpeech(t *testing.T, srv *server, payload string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(payload))
	recorder := httptest.NewRecorder()
	srv.handleSpeech(recorder, request)
	return recorder
}

func TestSpeechReturnsAudioBytesForCompletedTask(t *testing.T) {
	fake := newFakeVibi(t, "completed")
	recorder := postSpeech(t, newTestServer(fake), `{"model":"eleven-v4","input":"你好","voice":"","response_format":"mp3"}`)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if contentType := recorder.Header().Get("Content-Type"); contentType != "audio/mpeg" {
		t.Fatalf("content type = %q", contentType)
	}
	if !bytes.Equal(recorder.Body.Bytes(), testAudio) {
		t.Fatalf("audio body mismatch: %q", recorder.Body.Bytes())
	}
	if fake.lastModel != "eleven_v4" {
		t.Fatalf("upstream model = %q", fake.lastModel)
	}
	if fake.lastText != "你好" {
		t.Fatalf("upstream text = %q", fake.lastText)
	}
}

func TestSpeechAcceptsUpstreamModelIDsAndVoiceOverride(t *testing.T) {
	fake := newFakeVibi(t, "completed")
	recorder := postSpeech(t, newTestServer(fake), `{"model":"eleven_v4_turbo","input":"hi","voice":"custom-voice"}`)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d", recorder.Code)
	}
	if fake.lastModel != "eleven_v4_turbo" {
		t.Fatalf("upstream model = %q", fake.lastModel)
	}
}

func TestSpeechRejectsInvalidInput(t *testing.T) {
	fake := newFakeVibi(t, "completed")
	srv := newTestServer(fake)
	cases := map[string]string{
		"unknown model":  `{"model":"gpt-4o","input":"hi"}`,
		"empty input":    `{"model":"eleven-v4","input":"   "}`,
		"too many chars": fmt.Sprintf(`{"model":"eleven-v3","input":%q}`, strings.Repeat("字", 5001)),
	}
	for name, payload := range cases {
		t.Run(name, func(t *testing.T) {
			recorder := postSpeech(t, srv, payload)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
			}
			if fake.polls.Load() != 0 {
				t.Fatalf("invalid request reached the upstream")
			}
		})
	}
}

func TestSpeechMapsFailedTaskToBadGateway(t *testing.T) {
	fake := newFakeVibi(t, "failed")
	recorder := postSpeech(t, newTestServer(fake), `{"model":"eleven-v4","input":"你好"}`)
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "upstream generation failed") {
		t.Fatalf("unexpected body %s", recorder.Body.String())
	}
}

func TestSpeechTimesOutWithGatewayTimeout(t *testing.T) {
	fake := newFakeVibi(t, "processing")
	recorder := postSpeech(t, newTestServer(fake), `{"model":"eleven-v4","input":"你好"}`)
	if recorder.Code != http.StatusGatewayTimeout {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
	if fake.polls.Load() < 2 {
		t.Fatalf("expected repeated polling, got %d", fake.polls.Load())
	}
}

func TestSpeechRejectsNonAudioResponse(t *testing.T) {
	fake := newFakeVibi(t, "completed")
	fake.audioType = "application/json"
	recorder := postSpeech(t, newTestServer(fake), `{"model":"eleven-v4","input":"你好"}`)
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
}

func TestSpeechReportsSubmitFailure(t *testing.T) {
	fake := newFakeVibi(t, "completed")
	fake.submitStatus = http.StatusInternalServerError
	recorder := postSpeech(t, newTestServer(fake), `{"model":"eleven-v4","input":"你好"}`)
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
	}
}

func TestSpeechAcceptsEveryTextToSpeechAlias(t *testing.T) {
	fake := newFakeVibi(t, "completed")
	srv := newTestServer(fake)
	for alias, upstream := range map[string]string{
		"eleven-v4":                "eleven_v4",
		"eleven-v4-turbo":          "eleven_v4_turbo",
		"eleven-v3":                "eleven_v3",
		"eleven-v3-conversational": "eleven_v3_conversational",
		"eleven-multilingual-v2":   "eleven_multilingual_v2",
		"eleven-flash-v2.5":        "eleven_flash_v2_5",
		"eleven-turbo-v2.5":        "eleven_turbo_v2_5",
		"eleven-turbo-v2":          "eleven_turbo_v2",
		"eleven-flash-v2":          "eleven_flash_v2",
		"eleven-storytel-v2":       "eleven_storytel_v2",
	} {
		t.Run(alias, func(t *testing.T) {
			recorder := postSpeech(t, srv, fmt.Sprintf(`{"model":%q,"input":"hi"}`, alias))
			if recorder.Code != http.StatusOK {
				t.Fatalf("status = %d, body = %s", recorder.Code, recorder.Body.String())
			}
			if fake.lastModel != upstream {
				t.Fatalf("upstream model = %q, want %q", fake.lastModel, upstream)
			}
		})
	}
}

func TestSpeechRejectsSpeechToSpeechModels(t *testing.T) {
	fake := newFakeVibi(t, "completed")
	recorder := postSpeech(t, newTestServer(fake), `{"model":"eleven-multilingual-sts-v2","input":"hi"}`)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d", recorder.Code)
	}
}
