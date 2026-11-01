// Command vibi-tts adapts the asynchronous Vibi text-to-speech API to the
// synchronous OpenAI speech contract expected by New API's /v1/audio/speech.
//
// New API forwards {"model","input","voice","response_format","speed"} and needs
// HTTP 200 with raw audio bytes. Vibi answers 202 with a task id, so this shim
// submits the task, polls its history, and streams the finished MP3 back.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// errTaskFailed marks a task the upstream finished unsuccessfully. Vibi refunds
// credits for those, so telling the caller 502 makes a retry safe; a timeout
// stays 504 because the task may still complete and bill us.
var errTaskFailed = errors.New("upstream generation failed")

const (
	maxRequestBody = 1 << 20
	maxAudioBytes  = 32 << 20
)

// browserUserAgent keeps Cloudflare-fronted deployments from rejecting the
// adapter's HTTP signature outright. Hosts that also pin the TLS fingerprint
// still refuse non-browser clients; run this adapter from a host they accept.
const browserUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

func setUpstreamHeaders(request *http.Request, apiKey string) {
	request.Header.Set("xi-api-key", apiKey)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", browserUserAgent)
}

// modelAliases maps the model names sold through New API to the upstream ids
// reported by GET /v1/models?provider=elevenlabs.
//
// Only text-to-speech models belong here. The two `*_sts_v2` entries the
// upstream also lists are speech-to-speech (voice changer) models and cannot be
// driven by /v1/audio/speech.
var modelAliases = map[string]string{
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
}

func init() {
	// Accept the upstream ids as aliases too, so a channel can be pointed at
	// either spelling without a second mapping.
	upstreamIDs := make([]string, 0, len(modelAliases))
	for _, upstream := range modelAliases {
		upstreamIDs = append(upstreamIDs, upstream)
	}
	for _, upstream := range upstreamIDs {
		modelAliases[upstream] = upstream
	}
}

// modelLimits mirrors each model's documented per-request character limit.
var modelLimits = map[string]int{
	"eleven_v4":                10000,
	"eleven_v4_turbo":          10000,
	"eleven_v3":                5000,
	"eleven_v3_conversational": 5000,
	"eleven_multilingual_v2":   10000,
	"eleven_flash_v2_5":        40000,
	"eleven_turbo_v2_5":        40000,
	"eleven_turbo_v2":          30000,
	"eleven_flash_v2":          30000,
	"eleven_storytel_v2":       10000,
}

type config struct {
	listen       string
	baseURL      string
	apiKey       string
	defaultVoice string
	language     string
	proxyURL     string
	pollInterval time.Duration
	pollTimeout  time.Duration
	requestWait  time.Duration
}

type speechRequest struct {
	Model          string   `json:"model"`
	Input          string   `json:"input"`
	Voice          string   `json:"voice"`
	ResponseFormat string   `json:"response_format"`
	Speed          *float64 `json:"speed"`
}

type server struct {
	cfg    config
	client *http.Client
}

func main() {
	addr := flag.String("listen", envOrDefault("LISTEN_ADDR", "127.0.0.1:8090"), "listen address")
	flag.Parse()

	cfg := config{
		listen:       *addr,
		baseURL:      strings.TrimRight(envOrDefault("VIBI_BASE_URL", "https://api.vibi.pro"), "/"),
		apiKey:       os.Getenv("VIBI_API_KEY"),
		defaultVoice: os.Getenv("VIBI_VOICE_ID"),
		language:     envOrDefault("VIBI_LANGUAGE_CODE", "zh"),
		proxyURL:     firstNonEmpty(os.Getenv("VIBI_PROXY_URL"), os.Getenv("HTTPS_PROXY"), os.Getenv("https_proxy")),
		pollInterval: durationFromEnv("VIBI_POLL_INTERVAL", time.Second),
		pollTimeout:  durationFromEnv("VIBI_POLL_TIMEOUT", 90*time.Second),
		requestWait:  durationFromEnv("VIBI_REQUEST_TIMEOUT", 20*time.Second),
	}
	if cfg.apiKey == "" {
		log.Fatal("VIBI_API_KEY is required")
	}
	if cfg.defaultVoice == "" {
		log.Fatal("VIBI_VOICE_ID is required")
	}

	transport := http.DefaultTransport.(*http.Transport).Clone()
	if cfg.proxyURL != "" {
		proxy, err := url.Parse(cfg.proxyURL)
		if err != nil {
			log.Fatalf("invalid VIBI_PROXY_URL: %v", err)
		}
		transport.Proxy = http.ProxyURL(proxy)
	}
	srv := &server{cfg: cfg, client: &http.Client{Timeout: cfg.requestWait, Transport: transport}}
	if cfg.proxyURL != "" {
		log.Printf("routing upstream through proxy %s", cfg.proxyURL)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "upstream": cfg.baseURL})
	})
	mux.HandleFunc("/v1/audio/speech", srv.handleSpeech)

	httpServer := &http.Server{
		Addr:              cfg.listen,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("vibi-tts listening on %s upstream=%s poll=%s/%s", cfg.listen, cfg.baseURL, cfg.pollInterval, cfg.pollTimeout)
	if err := httpServer.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

func (s *server) handleSpeech(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	start := time.Now()

	var req speechRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBody))
	if err := decoder.Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid request body: "+err.Error())
		return
	}

	upstreamModel, ok := modelAliases[strings.ToLower(strings.TrimSpace(req.Model))]
	if !ok {
		writeAPIError(w, http.StatusBadRequest, "unknown model "+strconv.Quote(req.Model))
		return
	}
	text := req.Input
	if strings.TrimSpace(text) == "" {
		writeAPIError(w, http.StatusBadRequest, "input is required")
		return
	}
	if limit, ok := modelLimits[upstreamModel]; ok && utf8.RuneCountInString(text) > limit {
		writeAPIError(w, http.StatusBadRequest, fmt.Sprintf("input exceeds %d characters for %s", limit, upstreamModel))
		return
	}
	voice := strings.TrimSpace(req.Voice)
	if voice == "" {
		voice = s.cfg.defaultVoice
	}

	ctx, cancel := context.WithTimeout(r.Context(), s.cfg.pollTimeout+s.cfg.requestWait*2)
	defer cancel()
	taskID, err := s.submit(ctx, upstreamModel, voice, text)
	if err != nil {
		// Nothing was queued (or the request never reached the upstream), so a
		// caller retry cannot buy a second generation.
		log.Printf("submit failed model=%s chars=%d err=%v", upstreamModel, utf8.RuneCountInString(text), err)
		writeAPIError(w, http.StatusBadGateway, "upstream submit failed: "+err.Error())
		return
	}

	audioURL, credits, err := s.poll(ctx, taskID)
	if err != nil {
		if errors.Is(err, errTaskFailed) {
			log.Printf("task failed task=%s model=%s err=%v", taskID, upstreamModel, err)
			writeAPIError(w, http.StatusBadGateway, err.Error())
			return
		}
		// The job may already be paid for upstream. Answering 504 keeps New API
		// from retrying and charging the supplier a second time.
		log.Printf("poll failed task=%s model=%s err=%v", taskID, upstreamModel, err)
		writeAPIError(w, http.StatusGatewayTimeout, "upstream generation did not finish: "+err.Error())
		return
	}

	if err := s.streamAudio(w, audioURL); err != nil {
		log.Printf("audio fetch failed task=%s err=%v", taskID, err)
		writeAPIError(w, http.StatusBadGateway, "audio download failed: "+err.Error())
		return
	}
	log.Printf("speech ok task=%s model=%s chars=%d credits=%d ms=%d", taskID, upstreamModel, utf8.RuneCountInString(text), credits, time.Since(start).Milliseconds())
}

func (s *server) submit(ctx context.Context, model, voice, text string) (string, error) {
	body, err := json.Marshal(map[string]any{
		"text":          text,
		"model_id":      model,
		"provider":      "elevenlabs",
		"language_code": s.cfg.language,
	})
	if err != nil {
		return "", err
	}
	endpoint := fmt.Sprintf("%s/v1/text-to-speech/%s", s.cfg.baseURL, voice)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(string(body)))
	if err != nil {
		return "", err
	}
	setUpstreamHeaders(request, s.cfg.apiKey)
	request.Header.Set("Content-Type", "application/json")

	response, err := s.client.Do(request)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(response.Body, maxRequestBody))
	if err != nil {
		return "", err
	}
	if response.StatusCode != http.StatusAccepted {
		return "", fmt.Errorf("status %d: %s", response.StatusCode, trimBody(payload))
	}
	var accepted struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(payload, &accepted); err != nil {
		return "", fmt.Errorf("invalid submit response: %w", err)
	}
	if accepted.ID == "" {
		return "", errors.New("submit response缺少任务 id")
	}
	return accepted.ID, nil
}

func (s *server) poll(ctx context.Context, taskID string) (string, int, error) {
	endpoint := fmt.Sprintf("%s/v1/history/%s", s.cfg.baseURL, taskID)
	deadline := time.Now().Add(s.cfg.pollTimeout)
	for {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return "", 0, err
		}
		setUpstreamHeaders(request, s.cfg.apiKey)
		response, err := s.client.Do(request)
		if err != nil {
			return "", 0, err
		}
		payload, readErr := io.ReadAll(io.LimitReader(response.Body, maxRequestBody))
		response.Body.Close()
		if readErr != nil {
			return "", 0, readErr
		}
		if response.StatusCode != http.StatusOK {
			return "", 0, fmt.Errorf("status %d: %s", response.StatusCode, trimBody(payload))
		}
		var task struct {
			Status          string `json:"status"`
			CreditsDeducted int    `json:"credits_deducted"`
			Error           string `json:"error"`
			Result          struct {
				AudioURL string `json:"audio_url"`
			} `json:"result"`
		}
		if err := json.Unmarshal(payload, &task); err != nil {
			return "", 0, fmt.Errorf("invalid history response: %w", err)
		}
		switch task.Status {
		case "completed":
			if task.Result.AudioURL == "" {
				return "", 0, errors.New("completed without audio_url")
			}
			return task.Result.AudioURL, task.CreditsDeducted, nil
		case "failed":
			return "", 0, fmt.Errorf("%w: %s", errTaskFailed, task.Error)
		}
		if time.Now().After(deadline) {
			return "", 0, fmt.Errorf("timed out after %s (status %q)", s.cfg.pollTimeout, task.Status)
		}
		select {
		case <-ctx.Done():
			return "", 0, ctx.Err()
		case <-time.After(s.cfg.pollInterval):
		}
	}
}

func (s *server) streamAudio(w http.ResponseWriter, audioURL string) error {
	request, err := http.NewRequest(http.MethodGet, audioURL, nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", browserUserAgent)
	response, err := s.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return fmt.Errorf("status %d: %s", response.StatusCode, trimBody(body))
	}
	contentType := response.Header.Get("Content-Type")
	if !strings.HasPrefix(contentType, "audio/") {
		return fmt.Errorf("unexpected content type %q", contentType)
	}
	audio, err := io.ReadAll(io.LimitReader(response.Body, maxAudioBytes))
	if err != nil {
		return err
	}
	if len(audio) == 0 {
		return errors.New("empty audio body")
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(audio)))
	w.WriteHeader(http.StatusOK)
	_, err = w.Write(audio)
	return err
}

func writeAPIError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]any{"message": message, "type": "upstream_error"},
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func trimBody(payload []byte) string {
	text := strings.TrimSpace(string(payload))
	if len(text) > 300 {
		return text[:300] + "…"
	}
	return text
}

func envOrDefault(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func durationFromEnv(key string, fallback time.Duration) time.Duration {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := time.ParseDuration(value)
	if err != nil || parsed <= 0 {
		log.Printf("ignoring invalid %s=%q", key, value)
		return fallback
	}
	return parsed
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
