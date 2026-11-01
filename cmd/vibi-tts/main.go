// Command vibi-tts adapts the asynchronous Vibi text-to-speech API to the
// synchronous OpenAI speech contract expected by New API's /v1/audio/speech.
//
// New API forwards {"model","input","voice","response_format","speed"} and needs
// HTTP 200 with raw audio bytes. Vibi answers 202 with a task id, so this shim
// submits the task, polls its history, and streams the finished MP3 back.
//
// Because a generation takes seconds, the shim keeps three production concerns
// in front of the upstream: a content-addressed audio cache (a repeated line is
// never billed twice), a bounded in-flight limit (a burst cannot flood the
// upstream queue), and an optional secondary upstream for failover.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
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

type upstream struct {
	baseURL string
	apiKey  string
}

type config struct {
	listen       string
	primary      upstream
	fallback     upstream
	defaultVoice string
	language     string
	cacheDir     string
	cacheTTL     time.Duration
	maxInFlight  int
	queueWait    time.Duration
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
	slots  chan struct{}

	healthMu  sync.Mutex
	healthAt  time.Time
	healthOK  bool
	healthErr string
}

func main() {
	addr := flag.String("listen", envOrDefault("LISTEN_ADDR", "127.0.0.1:8090"), "listen address")
	flag.Parse()

	cfg := config{
		listen: *addr,
		primary: upstream{
			baseURL: strings.TrimRight(envOrDefault("VIBI_BASE_URL", "https://api.vibi.pro"), "/"),
			apiKey:  os.Getenv("VIBI_API_KEY"),
		},
		fallback: upstream{
			baseURL: strings.TrimRight(strings.TrimSpace(os.Getenv("VIBI_FALLBACK_BASE_URL")), "/"),
			apiKey:  strings.TrimSpace(os.Getenv("VIBI_FALLBACK_API_KEY")),
		},
		defaultVoice: os.Getenv("VIBI_VOICE_ID"),
		language:     envOrDefault("VIBI_LANGUAGE_CODE", "zh"),
		cacheDir:     envOrDefault("VIBI_CACHE_DIR", "cache"),
		cacheTTL:     durationFromEnv("VIBI_CACHE_TTL", 168*time.Hour),
		maxInFlight:  intFromEnv("VIBI_MAX_IN_FLIGHT", 4),
		queueWait:    durationFromEnv("VIBI_QUEUE_TIMEOUT", 10*time.Second),
		pollInterval: durationFromEnv("VIBI_POLL_INTERVAL", 500*time.Millisecond),
		pollTimeout:  durationFromEnv("VIBI_POLL_TIMEOUT", 120*time.Second),
		requestWait:  durationFromEnv("VIBI_REQUEST_TIMEOUT", 20*time.Second),
	}
	if cfg.primary.apiKey == "" {
		log.Fatal("VIBI_API_KEY is required")
	}
	if cfg.defaultVoice == "" {
		log.Fatal("VIBI_VOICE_ID is required")
	}
	if (cfg.fallback.baseURL == "") != (cfg.fallback.apiKey == "") {
		log.Fatal("VIBI_FALLBACK_BASE_URL and VIBI_FALLBACK_API_KEY must be set together")
	}

	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = cfg.maxInFlight + 2
	if proxyURL := firstNonEmpty(os.Getenv("VIBI_PROXY_URL"), os.Getenv("HTTPS_PROXY"), os.Getenv("https_proxy")); proxyURL != "" {
		proxy, err := url.Parse(proxyURL)
		if err != nil {
			log.Fatalf("invalid proxy URL: %v", err)
		}
		transport.Proxy = http.ProxyURL(proxy)
		log.Printf("routing upstream through proxy %s", proxy.Redacted())
	}

	srv := &server{
		cfg:    cfg,
		client: &http.Client{Timeout: cfg.requestWait, Transport: transport},
		slots:  make(chan struct{}, cfg.maxInFlight),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", srv.handleHealth)
	mux.HandleFunc("/v1/audio/speech", srv.handleSpeech)

	httpServer := &http.Server{
		Addr:              cfg.listen,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("vibi-tts listening on %s upstream=%s fallback=%v cache=%s ttl=%s in-flight=%d queue=%s poll=%s/%s",
		cfg.listen, cfg.primary.baseURL, cfg.fallback.baseURL != "", cfg.cacheDir, cfg.cacheTTL,
		cfg.maxInFlight, cfg.queueWait, cfg.pollInterval, cfg.pollTimeout)
	if err := httpServer.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}

func (s *server) handleHealth(w http.ResponseWriter, r *http.Request) {
	payload := map[string]any{"ok": true, "upstream": s.cfg.primary.baseURL, "fallback": s.cfg.fallback.baseURL != ""}
	if r.URL.Query().Get("deep") == "" {
		writeJSON(w, http.StatusOK, payload)
		return
	}
	ok, detail := s.upstreamHealthy(r.Context())
	payload["upstream_ok"] = ok
	payload["upstream_detail"] = detail
	status := http.StatusOK
	if !ok {
		status = http.StatusServiceUnavailable
	}
	writeJSON(w, status, payload)
}

// upstreamHealthy probes the upstream at most once per 30s so a monitoring loop
// cannot amplify into upstream traffic.
func (s *server) upstreamHealthy(ctx context.Context) (bool, string) {
	s.healthMu.Lock()
	defer s.healthMu.Unlock()
	if time.Since(s.healthAt) < 30*time.Second {
		return s.healthOK, s.healthErr
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, s.cfg.primary.baseURL+"/v1/auth/me", nil)
	if err != nil {
		return false, err.Error()
	}
	setUpstreamHeaders(request, s.cfg.primary.apiKey)
	response, err := s.client.Do(request)
	s.healthAt = time.Now()
	if err != nil {
		s.healthOK, s.healthErr = false, err.Error()
		return s.healthOK, s.healthErr
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		s.healthOK, s.healthErr = false, fmt.Sprintf("status %d", response.StatusCode)
		return s.healthOK, s.healthErr
	}
	s.healthOK, s.healthErr = true, ""
	return s.healthOK, s.healthErr
}

func (s *server) handleSpeech(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	start := time.Now()

	var req speechRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBody)).Decode(&req); err != nil {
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
	chars := utf8.RuneCountInString(text)
	if limit, ok := modelLimits[upstreamModel]; ok && chars > limit {
		writeAPIError(w, http.StatusBadRequest, fmt.Sprintf("input exceeds %d characters for %s", limit, upstreamModel))
		return
	}
	voice := strings.TrimSpace(req.Voice)
	if voice == "" {
		voice = s.cfg.defaultVoice
	}

	cacheKey := speechCacheKey(upstreamModel, voice, s.cfg.language, text)
	if audio, ok := s.cacheGet(cacheKey); ok {
		log.Printf("speech cache-hit model=%s chars=%d bytes=%d ms=%d", upstreamModel, chars, len(audio), time.Since(start).Milliseconds())
		writeAudio(w, audio)
		return
	}

	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	case <-time.After(s.cfg.queueWait):
		writeAPIError(w, http.StatusTooManyRequests, "server busy: too many pending speech requests")
		return
	case <-r.Context().Done():
		writeAPIError(w, http.StatusRequestTimeout, "client cancelled while queued")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), s.cfg.pollTimeout+s.cfg.requestWait*2)
	defer cancel()

	taskID, used, err := s.submitWithFailover(ctx, upstreamModel, voice, text)
	if err != nil {
		// Nothing was queued (or the request never reached an upstream), so a
		// caller retry cannot buy a second generation.
		log.Printf("submit failed model=%s chars=%d err=%v", upstreamModel, chars, err)
		writeAPIError(w, http.StatusBadGateway, "upstream submit failed: "+err.Error())
		return
	}

	audioURL, credits, err := s.poll(ctx, used, taskID)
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

	audio, err := s.fetchAudio(ctx, audioURL)
	if err != nil {
		log.Printf("audio fetch failed task=%s err=%v", taskID, err)
		writeAPIError(w, http.StatusBadGateway, "audio download failed: "+err.Error())
		return
	}
	if err := s.cachePut(cacheKey, audio); err != nil {
		log.Printf("cache write failed key=%s err=%v", cacheKey[:12], err)
	}
	log.Printf("speech ok task=%s model=%s chars=%d credits=%d bytes=%d ms=%d", taskID, upstreamModel, chars, credits, len(audio), time.Since(start).Milliseconds())
	writeAudio(w, audio)
}

// submitWithFailover tries the primary upstream, then the configured fallback.
// The upstream that accepted the task is returned so polling follows it.
func (s *server) submitWithFailover(ctx context.Context, model, voice, text string) (string, upstream, error) {
	taskID, err := s.submit(ctx, s.cfg.primary, model, voice, text)
	if err == nil {
		return taskID, s.cfg.primary, nil
	}
	if s.cfg.fallback.baseURL == "" {
		return "", upstream{}, err
	}
	log.Printf("primary submit failed, trying fallback: %v", err)
	taskID, fallbackErr := s.submit(ctx, s.cfg.fallback, model, voice, text)
	if fallbackErr != nil {
		return "", upstream{}, fmt.Errorf("primary: %v; fallback: %w", err, fallbackErr)
	}
	return taskID, s.cfg.fallback, nil
}

func (s *server) submit(ctx context.Context, target upstream, model, voice, text string) (string, error) {
	body, err := json.Marshal(map[string]any{
		"text":          text,
		"model_id":      model,
		"provider":      "elevenlabs",
		"language_code": s.cfg.language,
	})
	if err != nil {
		return "", err
	}
	endpoint := fmt.Sprintf("%s/v1/text-to-speech/%s", target.baseURL, voice)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(string(body)))
	if err != nil {
		return "", err
	}
	setUpstreamHeaders(request, target.apiKey)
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
		return "", errors.New("submit response lacks a task id")
	}
	return accepted.ID, nil
}

func (s *server) poll(ctx context.Context, target upstream, taskID string) (string, int, error) {
	endpoint := fmt.Sprintf("%s/v1/history/%s", target.baseURL, taskID)
	deadline := time.Now().Add(s.cfg.pollTimeout)
	interval := s.cfg.pollInterval
	for {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return "", 0, err
		}
		setUpstreamHeaders(request, target.apiKey)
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
		case <-time.After(interval):
		}
		// Spending a fixed poll rate on a multi-second render is mostly waste;
		// back off to at most two seconds.
		if interval < 2*time.Second {
			interval = interval * 3 / 2
		}
	}
}

func (s *server) fetchAudio(ctx context.Context, audioURL string) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, audioURL, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("User-Agent", browserUserAgent)
	response, err := s.client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return nil, fmt.Errorf("status %d: %s", response.StatusCode, trimBody(body))
	}
	contentType := response.Header.Get("Content-Type")
	if !strings.HasPrefix(contentType, "audio/") {
		return nil, fmt.Errorf("unexpected content type %q", contentType)
	}
	audio, err := io.ReadAll(io.LimitReader(response.Body, maxAudioBytes))
	if err != nil {
		return nil, err
	}
	if len(audio) == 0 {
		return nil, errors.New("empty audio body")
	}
	return audio, nil
}

func speechCacheKey(model, voice, language, text string) string {
	sum := sha256.Sum256([]byte(strings.Join([]string{model, voice, language, text}, "\x00")))
	return hex.EncodeToString(sum[:])
}

func (s *server) cachePath(key string) string {
	return filepath.Join(s.cfg.cacheDir, key[:2], key+".mp3")
}

func (s *server) cacheGet(key string) ([]byte, bool) {
	path := s.cachePath(key)
	info, err := os.Stat(path)
	if err != nil || time.Since(info.ModTime()) > s.cfg.cacheTTL {
		return nil, false
	}
	audio, err := os.ReadFile(path)
	if err != nil || len(audio) == 0 {
		return nil, false
	}
	return audio, true
}

func (s *server) cachePut(key string, audio []byte) error {
	path := s.cachePath(key)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(path), "audio-*.tmp")
	if err != nil {
		return err
	}
	name := temp.Name()
	if _, err := temp.Write(audio); err != nil {
		temp.Close()
		os.Remove(name)
		return err
	}
	if err := temp.Close(); err != nil {
		os.Remove(name)
		return err
	}
	return os.Rename(name, path)
}

func writeAudio(w http.ResponseWriter, audio []byte) {
	w.Header().Set("Content-Type", "audio/mpeg")
	w.Header().Set("Content-Length", strconv.Itoa(len(audio)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(audio)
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

func intFromEnv(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < 1 {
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
