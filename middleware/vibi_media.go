package middleware

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/gin-gonic/gin"
)

const (
	vibiDurationHeader     = "X-NewApi-Vibi-Duration-Seconds"
	vibiFileBytesHeader    = "X-NewApi-Vibi-File-Bytes"
	vibiMediaVerified      = "X-NewApi-Vibi-Media-Verified"
	vibiSTTRateHeader      = "X-NewApi-Vibi-STT-Credits-Per-Second"
	vibiResolvedVoices     = "X-NewApi-Vibi-Resolved-Voices"
	vibiMaxMediaBytes      = 64 << 20
	vibiMaxChangerBytes    = 50 << 20
	vibiMaxTaskDurationSec = 9000
	vibiMaxChangerDuration = 300
	vibiMaxJSONBytes       = 1 << 20
)

// mediaProbeSlots bounds CPU used by ffprobe when concurrent multipart
// requests arrive. Multipart parsing reads from an independent BodyStorage
// reader, so disk-backed uploads are not copied into a second large buffer.
var mediaProbeSlots = make(chan struct{}, 2)

var (
	mediaProbeBinaryLookup = exec.LookPath
	mediaProbeTimeout      = 15 * time.Second
)

type vibiMediaFacts struct {
	DurationSeconds float64
	SizeBytes       int64
	VoiceID         string
	FileName        string
}

var vibiFormatAliases = map[string]map[string][]string{
	"stt": {
		".aac":  {"aac"},
		".aif":  {"aiff"},
		".aiff": {"aiff"},
		".flac": {"flac"},
		".m4a":  {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
		".mp3":  {"mp3"},
		".oga":  {"ogg"},
		".ogg":  {"ogg"},
		".opus": {"ogg", "opus"},
		".wav":  {"wav"},
		".webm": {"matroska", "webm"},
	},
	"changer": {
		".flac": {"flac"},
		".m4a":  {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
		".mkv":  {"matroska", "webm"},
		".mov":  {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
		".mp3":  {"mp3"},
		".mp4":  {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
		".oga":  {"ogg"},
		".ogg":  {"ogg"},
		".wav":  {"wav"},
		".webm": {"matroska", "webm"},
	},
	"dubbing": {
		".aac": {"aac"},
		".m4a": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
		".mov": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
		".mp3": {"mp3"},
		".mp4": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
		".wav": {"wav"},
	},
}

// VibiMediaProbe clears caller-controlled metadata and adds facts measured
// from the uploaded file before the plugin decodes the request or reserves
// quota. The middleware is installed only on the pinned Vibi plugin route.
func VibiMediaProbe() gin.HandlerFunc {
	return func(c *gin.Context) {
		pinnedValue, exists := c.Get(jsplugin.ContextKeyPinnedRoute)
		pinned, ok := pinnedValue.(jsplugin.PinnedRoute)
		if !exists || !ok || pinned.Plugin == nil || pinned.Plugin.Meta.Key != "vibi" {
			c.Next()
			return
		}

		stripVibiMediaHeaders(c.Request.Header)
		if c.Request.Method != http.MethodPost {
			c.Next()
			return
		}
		resolved := make(map[string]string)
		if strings.Contains(c.Request.Header.Get("Content-Type"), "application/json") {
			if c.Request.ContentLength > vibiMaxJSONBytes {
				writeVibiMediaError(c, http.StatusRequestEntityTooLarge, "Voice task JSON requests are limited to 1 MiB")
				return
			}
			if c.Request.ContentLength < 0 {
				c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, vibiMaxJSONBytes)
			}
			storage, err := common.GetBodyStorage(c)
			if err != nil {
				if common.IsRequestBodyTooLargeError(err) {
					writeVibiMediaError(c, http.StatusRequestEntityTooLarge, "Voice task JSON requests are limited to 1 MiB")
					return
				}
				writeVibiMediaError(c, http.StatusBadRequest, "Invalid voice task request")
				return
			}
			if storage.Size() > vibiMaxJSONBytes {
				writeVibiMediaError(c, http.StatusRequestEntityTooLarge, "Voice task JSON requests are limited to 1 MiB")
				return
			}
			body, err := storage.Bytes()
			if err != nil {
				writeVibiMediaError(c, http.StatusBadRequest, "Invalid voice task request")
				return
			}
			var input any
			if err = common.Unmarshal(body, &input); err != nil || !authorizeVibiVoices(c, input, resolved, 0) {
				if !c.IsAborted() {
					writeVibiMediaError(c, http.StatusBadRequest, "Invalid voice task request")
				}
				return
			}
		}
		if strings.HasSuffix(c.Request.URL.Path, "/retry") {
			parts := strings.Split(strings.Trim(c.Request.URL.Path, "/"), "/")
			if len(parts) >= 2 {
				origin, found, err := model.GetByTaskId(c.GetInt("id"), parts[len(parts)-2])
				if err != nil || !found || origin == nil || string(origin.Platform) != "vibi" {
					writeVibiMediaError(c, http.StatusNotFound, "Voice task not found")
					return
				}
				for _, raw := range [][]byte{origin.Data, origin.PrivateData.PluginState} {
					var input any
					if len(raw) > 0 && common.Unmarshal(raw, &input) == nil && !authorizeVibiVoices(c, input, resolved, 0) {
						return
					}
				}
			}
		}
		kind := vibiMediaKind(c.Request.URL.Path)
		if kind == "" {
			setVibiResolvedVoiceHeader(c, resolved)
			c.Next()
			return
		}

		select {
		case mediaProbeSlots <- struct{}{}:
			defer func() { <-mediaProbeSlots }()
		default:
			writeVibiMediaError(c, http.StatusTooManyRequests, "Media checks are busy; try again shortly")
			return
		}

		facts, err := probeVibiMultipartMedia(c)
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, errVibiMediaBusy) {
				status = http.StatusTooManyRequests
			} else if errors.Is(err, common.ErrRequestBodyTooLarge) {
				status = http.StatusRequestEntityTooLarge
			} else if errors.Is(err, errVibiProbeUnavailable) {
				status = http.StatusServiceUnavailable
			}
			writeVibiMediaError(c, status, "The uploaded file must be a supported audio/video file with a verifiable duration")
			return
		}

		if facts.SizeBytes > vibiMaxMediaBytes {
			writeVibiMediaError(c, http.StatusRequestEntityTooLarge, "Voice task uploads are limited to 64 MB")
			return
		}
		if facts.VoiceID != "" && !authorizeVibiVoice(c, facts.VoiceID, resolved) {
			return
		}
		setVibiResolvedVoiceHeader(c, resolved)
		maxDuration := float64(vibiMaxTaskDurationSec)
		if kind == "changer" {
			maxDuration = float64(vibiMaxChangerDuration)
		}
		if facts.DurationSeconds <= 0 || facts.DurationSeconds > maxDuration {
			writeVibiMediaError(c, http.StatusBadRequest, "The uploaded file duration is outside the supported limit")
			return
		}

		c.Request.Header.Set(vibiDurationHeader, strconv.FormatFloat(facts.DurationSeconds, 'f', 6, 64))
		c.Request.Header.Set(vibiFileBytesHeader, strconv.FormatInt(facts.SizeBytes, 10))
		c.Request.Header.Set(vibiMediaVerified, "1")
		if kind == "stt" {
			rate, ok := parseVibiSTTBudgetRate(osGetenv("VIBI_STT_CREDITS_PER_SECOND"))
			if !ok {
				writeVibiMediaError(c, http.StatusServiceUnavailable, "Speech-to-text is temporarily unavailable because its billing budget is not configured")
				return
			}
			c.Request.Header.Set(vibiSTTRateHeader, strconv.FormatFloat(rate, 'f', 6, 64))
		}
		c.Next()
	}
}

func setVibiResolvedVoiceHeader(c *gin.Context, resolved map[string]string) {
	if len(resolved) > 0 {
		encoded, _ := common.Marshal(resolved)
		c.Request.Header.Set(vibiResolvedVoices, string(encoded))
	}
}

func authorizeVibiVoice(c *gin.Context, value string, resolved map[string]string) bool {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > 191 || strings.Contains(value, "~s~") {
		writeVibiMediaError(c, http.StatusBadRequest, "Use a valid voice ID and separate voice settings")
		return false
	}
	if _, checked := resolved[value]; checked {
		return true
	}
	if len(resolved) >= 32 {
		writeVibiMediaError(c, http.StatusBadRequest, "Too many distinct voices in one task")
		return false
	}
	voice, err := model.ResolveUserVoiceForSpeech(c.GetInt("id"), value, resolvedVibiAdmin(c))
	if err != nil {
		status := http.StatusBadRequest
		message := "The selected voice is not ready or available"
		if errors.Is(err, model.ErrUserVoiceForbidden) {
			status = http.StatusForbidden
			message = "This voice is not available to this account"
		} else if errors.Is(err, model.ErrUserVoiceRetired) {
			message = "This voice is from the retired MiniMax line and can no longer synthesize; pick another one from the list"
		} else if !errors.Is(err, model.ErrNoUsableUserClone) && !errors.Is(err, model.ErrUserVoiceNotReady) &&
			!errors.Is(err, model.ErrOfficialCloneWrongGroup) && !errors.Is(err, model.ErrOfficialCloneStowed) {
			status = http.StatusServiceUnavailable
			message = "Unable to verify voice permissions"
		}
		writeVibiMediaError(c, status, message)
		return false
	}
	resolved[value] = voice
	return true
}

func resolvedVibiAdmin(c *gin.Context) bool { return c.GetInt("role") >= common.RoleAdminUser }

func authorizeVibiVoices(c *gin.Context, input any, resolved map[string]string, depth int) bool {
	if depth > 32 {
		writeVibiMediaError(c, http.StatusBadRequest, "Voice task metadata is too deeply nested")
		return false
	}
	switch value := input.(type) {
	case map[string]any:
		for name, item := range value {
			if name == "voice_id" {
				voice, valid := item.(string)
				if !valid || !authorizeVibiVoice(c, voice, resolved) {
					return false
				}
			} else if !authorizeVibiVoices(c, item, resolved, depth+1) {
				return false
			}
		}
	case []any:
		for _, item := range value {
			if !authorizeVibiVoices(c, item, resolved, depth+1) {
				return false
			}
		}
	}
	return true
}

var (
	errVibiProbeUnavailable = errors.New("ffprobe is unavailable or could not verify this file")
	errVibiMediaBusy        = errors.New("vibi media probe is busy")
	errVibiUnsupportedMedia = errors.New("uploaded file is not a supported audio/video container")
)

func vibiMediaKind(path string) string {
	path = strings.Trim(strings.TrimPrefix(path, "/vibi"), "/")
	switch {
	case path == "v1/speech-to-text" || strings.HasSuffix(path, "/v1/speech-to-text"):
		return "stt"
	case path == "v1/voice-jobs/stt" || strings.HasSuffix(path, "/v1/voice-jobs/stt"):
		return "stt"
	case path == "v1/voice-changer" || strings.HasSuffix(path, "/v1/voice-changer"):
		return "changer"
	case path == "v1/voice-jobs/changer" || strings.HasSuffix(path, "/v1/voice-jobs/changer"):
		return "changer"
	case path == "v1/aidubbing/upload/complete" || strings.HasSuffix(path, "/v1/aidubbing/upload/complete") ||
		path == "v1/aidubbing/create" || strings.HasSuffix(path, "/v1/aidubbing/create") ||
		path == "v1/voice-jobs/dubbing" || strings.HasSuffix(path, "/v1/voice-jobs/dubbing"):
		return "dubbing"
	default:
		return ""
	}
}

func stripVibiMediaHeaders(header http.Header) {
	for name := range header {
		if strings.HasPrefix(strings.ToLower(name), strings.ToLower("X-NewApi-Vibi-")) {
			header.Del(name)
		}
	}
}

func writeVibiMediaError(c *gin.Context, status int, message string) {
	c.Header("Cache-Control", "no-store")
	c.AbortWithStatusJSON(status, gin.H{"error": gin.H{"message": message}})
}

func probeVibiMultipartMedia(c *gin.Context) (vibiMediaFacts, error) {
	var empty vibiMediaFacts
	kind := vibiMediaKind(c.Request.URL.Path)
	maxFileBytes := int64(vibiMaxMediaBytes)
	if kind == "changer" {
		maxFileBytes = vibiMaxChangerBytes
	}
	contentType := strings.TrimSpace(c.Request.Header.Get("Content-Type"))
	mediaType, params, err := mime.ParseMediaType(contentType)
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return empty, fmt.Errorf("multipart file required")
	}
	maxBodyBytes := maxFileBytes + (2 << 20)
	if c.Request.ContentLength > maxBodyBytes {
		return empty, common.ErrRequestBodyTooLarge
	}
	if c.Request.ContentLength < 0 {
		// Bound chunked uploads too; the normal New API body storage ceiling is
		// much larger than this Vibi media request ceiling.
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBodyBytes)
	}
	storage, err := common.GetBodyStorage(c)
	if err != nil {
		if common.IsRequestBodyTooLargeError(err) {
			return empty, common.ErrRequestBodyTooLarge
		}
		return empty, fmt.Errorf("read request body: %w", err)
	}
	if storage.Size() > maxBodyBytes {
		return empty, common.ErrRequestBodyTooLarge
	}
	bodyReader, err := storage.NewReader()
	if err != nil {
		return empty, fmt.Errorf("read request body: %w", err)
	}
	defer bodyReader.Close()
	ffprobe, err := mediaProbeBinaryLookup("ffprobe")
	if err != nil {
		return empty, errVibiProbeUnavailable
	}
	probePath, probeFile, err := common.CreateDiskCacheFile(common.DiskCacheTypeBody)
	if err != nil {
		return empty, errVibiProbeUnavailable
	}
	defer func() {
		_ = probeFile.Close()
		_ = common.RemoveDiskCacheFile(probePath)
	}()

	reader := multipart.NewReader(bodyReader, params["boundary"])
	wantedFileField := "file"
	if kind == "changer" {
		wantedFileField = "audio"
	}
	var mediaBytes int64
	var voiceID string
	var fileName string
	fileFound := false
	partCount := 0
	for {
		part, nextErr := reader.NextPart()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			return empty, fmt.Errorf("invalid multipart body: %w", nextErr)
		}
		partCount++
		if partCount > 32 {
			_ = part.Close()
			return empty, errors.New("too many multipart fields")
		}
		if part.FileName() == "" {
			if part.FormName() == "voice_id" {
				value, readErr := io.ReadAll(io.LimitReader(part, 192))
				_ = part.Close()
				if readErr != nil || len(value) > 191 || voiceID != "" {
					return empty, errors.New("invalid voice field")
				}
				voiceID = string(value)
				continue
			}
			fieldBytes, readErr := io.Copy(io.Discard, io.LimitReader(part, (1<<20)+1))
			_ = part.Close()
			if readErr != nil || fieldBytes > 1<<20 {
				return empty, errors.New("multipart text field exceeds limit")
			}
			continue
		}
		if fileFound || part.FormName() != wantedFileField {
			_ = part.Close()
			return empty, errors.New("exactly one supported source media file is required")
		}
		fileFound = true
		fileName = part.FileName()
		mediaBytes, err = io.Copy(probeFile, io.LimitReader(part, maxFileBytes+1))
		_ = part.Close()
		if err != nil || mediaBytes <= 0 {
			return empty, errors.New("source media size is invalid")
		}
		if mediaBytes > maxFileBytes {
			return empty, common.ErrRequestBodyTooLarge
		}
	}
	if !fileFound {
		return empty, errors.New("source media file is required")
	}
	if err = probeFile.Close(); err != nil {
		return empty, errVibiProbeUnavailable
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), mediaProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffprobe, vibiFFProbeArgs(probePath)...)
	// The uploaded file may itself be a playlist (for example M3U8) that
	// references remote resources. ffprobe only needs local files to inspect
	// the already-uploaded media; deny every non-file protocol to prevent SSRF.
	// The local file is created with mode 0600 inside New API's configured disk
	// cache so FFprobe can inspect non-seekable container formats safely.
	var output boundedVibiProbeOutput
	cmd.Stdout = &output
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil || output.Overflow {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return empty, errVibiMediaBusy
		}
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				return empty, errVibiUnsupportedMedia
			}
		}
		return empty, errVibiProbeUnavailable
	}
	duration, err := parseVibiProbeOutput(output.Bytes(), kind, fileName)
	if err != nil {
		return empty, err
	}
	return vibiMediaFacts{DurationSeconds: duration, SizeBytes: mediaBytes, VoiceID: voiceID, FileName: fileName}, nil
}

func parseVibiProbeOutput(raw []byte, kind, fileName string) (float64, error) {
	var result struct {
		Streams []struct {
			CodecType string `json:"codec_type"`
		} `json:"streams"`
		Format struct {
			Name     string `json:"format_name"`
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if len(raw) == 0 || len(raw) > vibiProbeOutputLimit || common.Unmarshal(raw, &result) != nil {
		return 0, errVibiUnsupportedMedia
	}
	allowed, supported := vibiFormatAliases[kind][strings.ToLower(filepath.Ext(fileName))]
	if !supported || !vibiFormatNameMatches(result.Format.Name, allowed) {
		return 0, errVibiUnsupportedMedia
	}
	hasMediaStream := false
	for _, stream := range result.Streams {
		if stream.CodecType == "audio" || stream.CodecType == "video" {
			hasMediaStream = true
			break
		}
	}
	if !hasMediaStream {
		return 0, errVibiUnsupportedMedia
	}
	duration, err := strconv.ParseFloat(strings.TrimSpace(result.Format.Duration), 64)
	if err != nil || math.IsNaN(duration) || math.IsInf(duration, 0) || duration <= 0 {
		return 0, errVibiUnsupportedMedia
	}
	return duration, nil
}

func vibiFormatNameMatches(formatNames string, allowed []string) bool {
	for _, formatName := range strings.Split(strings.ToLower(formatNames), ",") {
		for _, candidate := range allowed {
			if strings.TrimSpace(formatName) == candidate {
				return true
			}
		}
	}
	return false
}

func vibiFFProbeArgs(inputPath string) []string {
	return []string{
		"-v", "error",
		"-protocol_whitelist", "file",
		"-show_entries", "format=duration,format_name:stream=codec_type",
		"-of", "json",
		"-i", inputPath,
	}
}

type boundedVibiProbeOutput struct {
	bytes.Buffer
	Overflow bool
}

const vibiProbeOutputLimit = 16 << 10

func (w *boundedVibiProbeOutput) Write(p []byte) (int, error) {
	if w.Len()+len(p) > vibiProbeOutputLimit {
		w.Overflow = true
		return 0, fmt.Errorf("probe output exceeds limit")
	}
	return w.Buffer.Write(p)
}

// osGetenv is split out so middleware tests can inject only the STT pricing
// fact without changing global process configuration.
var osGetenv = func(name string) string { return os.Getenv(name) }

func parseVibiSTTBudgetRate(value string) (float64, bool) {
	rate, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil || rate <= 0 || math.IsInf(rate, 0) || math.IsNaN(rate) || rate > 1000 {
		return 0, false
	}
	return rate, true
}
