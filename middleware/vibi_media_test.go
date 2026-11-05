package middleware

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/gin-gonic/gin"
)

func TestVibiFFProbeArgsAllowOnlyLocalFileProtocol(t *testing.T) {
	args := vibiFFProbeArgs(`D:\private\upload.tmp`)
	whitelistIndex := -1
	inputIndex := -1
	for index, arg := range args {
		if arg == "-protocol_whitelist" {
			whitelistIndex = index
		}
		if arg == "-i" {
			inputIndex = index
		}
	}
	if whitelistIndex < 0 || whitelistIndex+1 >= len(args) || args[whitelistIndex+1] != "file" {
		t.Fatalf("ffprobe must be restricted to the file protocol: %v", args)
	}
	if inputIndex <= whitelistIndex || inputIndex+1 >= len(args) || args[inputIndex+1] != `D:\private\upload.tmp` {
		t.Fatalf("ffprobe must pass the server-created local path as an argument after the whitelist: %v", args)
	}
	if !slices.Contains(args, "format=duration,format_name:stream=codec_type") || !slices.Contains(args, "json") {
		t.Fatalf("ffprobe must return bounded container and stream facts as JSON: %v", args)
	}
}

func TestParseVibiProbeOutputRequiresPerKindFormatAndMediaStreams(t *testing.T) {
	for _, test := range []struct {
		name     string
		kind     string
		filename string
		output   string
		want     float64
		wantErr  bool
	}{
		{
			name: "STT Opus in OGG", kind: "stt", filename: "speech.opus", want: 12.5,
			output: `{"streams":[{"codec_type":"audio"}],"format":{"format_name":"ogg","duration":"12.5"}}`,
		},
		{
			name: "changer MP4 aliases", kind: "changer", filename: "speech.mp4", want: 3,
			output: `{"streams":[{"codec_type":"video"},{"codec_type":"audio"}],"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2","duration":"3.0"}}`,
		},
		{
			name: "dubbing WAV", kind: "dubbing", filename: "source.wav", want: 1,
			output: `{"streams":[{"codec_type":"audio"}],"format":{"format_name":"wav","duration":"1"}}`,
		},
		{
			name: "playlist cannot claim duration", kind: "stt", filename: "source.mp3", wantErr: true,
			output: `{"streams":[{"codec_type":"audio"}],"format":{"format_name":"hls","duration":"30"}}`,
		},
		{
			name: "concat cannot claim duration", kind: "stt", filename: "source.mp3", wantErr: true,
			output: `{"streams":[{"codec_type":"audio"}],"format":{"format_name":"concat","duration":"30"}}`,
		},
		{
			name: "container needs an audio or video stream", kind: "stt", filename: "source.wav", wantErr: true,
			output: `{"streams":[{"codec_type":"data"}],"format":{"format_name":"wav","duration":"30"}}`,
		},
		{
			name: "actual container must match filename", kind: "dubbing", filename: "source.mp3", wantErr: true,
			output: `{"streams":[{"codec_type":"audio"}],"format":{"format_name":"wav","duration":"1"}}`,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := parseVibiProbeOutput([]byte(test.output), test.kind, test.filename)
			if test.wantErr {
				if err == nil {
					t.Fatalf("unsupported probe result was accepted: duration=%v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("valid probe result rejected: %v", err)
			}
			if got != test.want {
				t.Fatalf("duration = %v; want %v", got, test.want)
			}
		})
	}
}

func TestVibiMediaProbeInjectsFactsOnlyForSupportedWAV(t *testing.T) {
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe is unavailable")
	}
	t.Setenv("VIBI_STT_CREDITS_PER_SECOND", "1")
	oldTimeout := mediaProbeTimeout
	mediaProbeTimeout = 5 * time.Second
	t.Cleanup(func() { mediaProbeTimeout = oldTimeout })

	body, contentType := vibiMultipart(t, "file", "speech.wav", makePCM8kMonoWAV(1), map[string]string{"language_code": "en"})
	status, headers, reached, request := runVibiSTTProbe(t, body, contentType, true)
	if status != http.StatusNoContent || !reached {
		t.Fatalf("valid WAV did not pass media preflight: status=%d reached=%t", status, reached)
	}
	if headers.Get(vibiMediaVerified) != "1" {
		t.Fatalf("verified media fact missing: %v", headers)
	}
	if got := headers.Get(vibiFileBytesHeader); got != fmt.Sprint(len(makePCM8kMonoWAV(1))) {
		t.Fatalf("server file size = %q; want %d", got, len(makePCM8kMonoWAV(1)))
	}
	duration, err := strconv.ParseFloat(headers.Get(vibiDurationHeader), 64)
	if err != nil || duration < 0.99 || duration > 1.01 {
		t.Fatalf("ffprobe duration = %q; err=%v", headers.Get(vibiDurationHeader), err)
	}
	if headers.Get(vibiSTTRateHeader) != "1.000000" {
		t.Fatalf("server STT budget header = %q", headers.Get(vibiSTTRateHeader))
	}
	for _, name := range []string{vibiDurationHeader, vibiFileBytesHeader, vibiMediaVerified} {
		if request.Header.Get(name) != headers.Get(name) {
			t.Fatalf("trusted fact %s did not survive on the request", name)
		}
	}
}

func TestVibiMediaProbeRejectsPlaylistWithoutFetchingURLOrSettingFacts(t *testing.T) {
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe is unavailable")
	}
	t.Setenv("VIBI_STT_CREDITS_PER_SECOND", "1")
	oldTimeout := mediaProbeTimeout
	mediaProbeTimeout = 5 * time.Second
	t.Cleanup(func() { mediaProbeTimeout = oldTimeout })

	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "video/mp2t")
		_, _ = w.Write(make([]byte, 188*4))
	}))
	defer server.Close()
	playlist := []byte("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\n" + server.URL + "/segment.ts\n#EXT-X-ENDLIST\n")
	body, contentType := vibiMultipart(t, "file", "remote.m3u8", playlist, map[string]string{"language_code": "en"})
	status, _, reached, request := runVibiSTTProbe(t, body, contentType, false)
	if reached || status < 400 {
		t.Fatalf("playlist was accepted as media: status=%d reached=%t", status, reached)
	}
	if requests.Load() != 0 {
		t.Fatalf("malicious playlist caused %d HTTP request(s)", requests.Load())
	}
	for _, name := range []string{vibiDurationHeader, vibiFileBytesHeader, vibiMediaVerified, vibiSTTRateHeader} {
		if value := request.Header.Get(name); value != "" {
			t.Fatalf("rejected playlist received trusted header %s=%q", name, value)
		}
	}
}

func TestVibiJSONVoicePreflightBoundsKnownAndChunkedBodies(t *testing.T) {
	gin.SetMode(gin.TestMode)
	largeJSON := bytes.Repeat([]byte{' '}, vibiMaxJSONBytes+1)
	for _, chunked := range []bool{false, true} {
		t.Run(fmt.Sprintf("chunked=%t", chunked), func(t *testing.T) {
			router := gin.New()
			router.Use(BodyStorageCleanup())
			plugin := &jsplugin.LoadedPlugin{Meta: jsplugin.Meta{Key: "vibi"}}
			reached := false
			router.POST("/*path", func(c *gin.Context) {
				c.Set(jsplugin.ContextKeyPinnedRoute, jsplugin.PinnedRoute{Plugin: plugin})
				c.Next()
			}, VibiMediaProbe(), func(c *gin.Context) {
				reached = true
				c.Status(http.StatusNoContent)
			})
			request := httptest.NewRequest(http.MethodPost, "/v1/voice-jobs/tts", bytes.NewReader(largeJSON))
			request.Header.Set("Content-Type", "application/json")
			if chunked {
				request.ContentLength = -1
				request.TransferEncoding = []string{"chunked"}
			}
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusRequestEntityTooLarge || reached {
				t.Fatalf("oversized JSON was not rejected before decode: status=%d reached=%t body=%s", recorder.Code, reached, recorder.Body.String())
			}
		})
	}
}

func runVibiSTTProbe(t *testing.T, body []byte, contentType string, expectNext bool) (int, http.Header, bool, *http.Request) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(BodyStorageCleanup())
	plugin := &jsplugin.LoadedPlugin{Meta: jsplugin.Meta{Key: "vibi"}}
	var headers http.Header
	reached := false
	router.POST("/*path", func(c *gin.Context) {
		c.Set(jsplugin.ContextKeyPinnedRoute, jsplugin.PinnedRoute{Plugin: plugin})
		c.Next()
	}, VibiMediaProbe(), func(c *gin.Context) {
		reached = true
		headers = c.Request.Header.Clone()
		c.Status(http.StatusNoContent)
	})
	request := httptest.NewRequest(http.MethodPost, "/v1/voice-jobs/stt", bytes.NewReader(body))
	request.Header.Set("Content-Type", contentType)
	request.Header.Set("X-NewApi-Vibi-Duration-Seconds", "9999")
	request.Header.Set("X-NewApi-Vibi-File-Bytes", "1")
	request.Header.Set("X-NewApi-Vibi-Media-Verified", "1")
	request.Header.Set("X-NewApi-Vibi-STT-Credits-Per-Second", "999")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)
	if expectNext && !reached {
		t.Logf("valid media probe response: %s", strings.TrimSpace(recorder.Body.String()))
	}
	return recorder.Code, headers, reached, request
}

func vibiMultipart(t *testing.T, fileField, filename string, file []byte, fields map[string]string) ([]byte, string) {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile(fileField, filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(file); err != nil {
		t.Fatal(err)
	}
	for name, value := range fields {
		if err = writer.WriteField(name, value); err != nil {
			t.Fatal(err)
		}
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	return body.Bytes(), writer.FormDataContentType()
}

func makePCM8kMonoWAV(seconds int) []byte {
	const sampleRate = 8000
	dataSize := seconds * sampleRate
	data := make([]byte, 44+dataSize)
	copy(data[0:4], "RIFF")
	binary.LittleEndian.PutUint32(data[4:8], uint32(len(data)-8))
	copy(data[8:12], "WAVE")
	copy(data[12:16], "fmt ")
	binary.LittleEndian.PutUint32(data[16:20], 16)
	binary.LittleEndian.PutUint16(data[20:22], 1)
	binary.LittleEndian.PutUint16(data[22:24], 1)
	binary.LittleEndian.PutUint32(data[24:28], sampleRate)
	binary.LittleEndian.PutUint32(data[28:32], sampleRate)
	binary.LittleEndian.PutUint16(data[32:34], 1)
	binary.LittleEndian.PutUint16(data[34:36], 8)
	copy(data[36:40], "data")
	binary.LittleEndian.PutUint32(data[40:44], uint32(dataSize))
	for index := 44; index < len(data); index++ {
		data[index] = 128
	}
	return data
}
