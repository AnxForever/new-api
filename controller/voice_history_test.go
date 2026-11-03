package controller

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type voiceHistoryCreateResponse struct {
	Success bool                `json:"success"`
	Message string              `json:"message"`
	Data    voiceGenerationItem `json:"data"`
}

func voiceHistoryTestDB(t *testing.T) {
	t.Helper()
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.VoiceGeneration{}))
	t.Setenv("VOICE_HISTORY_DIR", t.TempDir())
}

func voiceHistoryRequest(method string, target string, body *bytes.Buffer, contentType string) (*gin.Context, *httptest.ResponseRecorder) {
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(method, target, body)
	if contentType != "" {
		context.Request.Header.Set("Content-Type", contentType)
	}
	context.Set("id", 7)
	return context, recorder
}

func TestVoiceGenerationLifecycle(t *testing.T) {
	voiceHistoryTestDB(t)

	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	part, err := writer.CreateFormFile("audio", "speech.mp3")
	require.NoError(t, err)
	_, err = part.Write([]byte("ID3 fake audio"))
	require.NoError(t, err)
	require.NoError(t, writer.WriteField("text", "hello world"))
	require.NoError(t, writer.WriteField("model", "eleven-v4"))
	require.NoError(t, writer.WriteField("voice_id", "voice-1"))
	require.NoError(t, writer.WriteField("voice_name", "Rachel"))
	require.NoError(t, writer.WriteField("segment_index", "2"))
	require.NoError(t, writer.WriteField("segment_total", "3"))
	require.NoError(t, writer.Close())

	context, recorder := voiceHistoryRequest(http.MethodPost, "/api/user/voice-generations", body, writer.FormDataContentType())
	CreateVoiceGeneration(context)
	require.Equal(t, http.StatusOK, recorder.Code)
	var created voiceHistoryCreateResponse
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &created))
	require.True(t, created.Success, created.Message)
	require.NotEmpty(t, created.Data.Id)
	assert.Equal(t, "hello world", created.Data.Text)
	assert.Equal(t, 2, created.Data.SegmentIndex)
	assert.Equal(t, 3, created.Data.SegmentTotal)

	// Listing returns metadata without audio.
	context, recorder = voiceHistoryRequest(http.MethodGet, "/api/user/voice-generations", bytes.NewBuffer(nil), "")
	ListVoiceGenerations(context)
	var listed struct {
		Success bool                  `json:"success"`
		Data    []voiceGenerationItem `json:"data"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &listed))
	require.True(t, listed.Success)
	require.Len(t, listed.Data, 1)

	// The owner can read their audio.
	context, recorder = voiceHistoryRequest(http.MethodGet, "/api/user/voice-generations/"+created.Data.Id+"/audio", bytes.NewBuffer(nil), "")
	context.Params = gin.Params{{Key: "id", Value: created.Data.Id}}
	GetVoiceGenerationAudio(context)
	context.Writer.WriteHeaderNow()
	assert.Equal(t, []byte("ID3 fake audio"), recorder.Body.Bytes())

	// Sharing creates a public token that serves the same bytes.
	context, recorder = voiceHistoryRequest(http.MethodPost, "/api/user/voice-generations/"+created.Data.Id+"/share", bytes.NewBuffer(nil), "")
	context.Params = gin.Params{{Key: "id", Value: created.Data.Id}}
	ShareVoiceGeneration(context)
	var shared struct {
		Success bool `json:"success"`
		Data    struct {
			ShareToken string `json:"share_token"`
		} `json:"data"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &shared))
	require.True(t, shared.Success)
	require.NotEmpty(t, shared.Data.ShareToken)

	context, recorder = voiceHistoryRequest(http.MethodGet, "/api/voice/share/"+shared.Data.ShareToken+"/audio", bytes.NewBuffer(nil), "")
	context.Params = gin.Params{{Key: "token", Value: shared.Data.ShareToken}}
	GetSharedVoiceAudio(context)
	context.Writer.WriteHeaderNow()
	assert.Equal(t, []byte("ID3 fake audio"), recorder.Body.Bytes())

	// Deleting removes the row and the stored file.
	context, recorder = voiceHistoryRequest(http.MethodDelete, "/api/user/voice-generations/"+created.Data.Id, bytes.NewBuffer(nil), "")
	context.Params = gin.Params{{Key: "id", Value: created.Data.Id}}
	DeleteVoiceGeneration(context)
	require.Equal(t, http.StatusOK, recorder.Code)

	context, recorder = voiceHistoryRequest(http.MethodGet, "/api/user/voice-generations/"+created.Data.Id+"/audio", bytes.NewBuffer(nil), "")
	context.Params = gin.Params{{Key: "id", Value: created.Data.Id}}
	GetVoiceGenerationAudio(context)
	context.Writer.WriteHeaderNow()
	assert.Equal(t, http.StatusNotFound, recorder.Code)
}

func TestVoiceGenerationCannotReadAnotherUsersAudio(t *testing.T) {
	voiceHistoryTestDB(t)
	require.NoError(t, model.CreateVoiceGeneration(&model.VoiceGeneration{
		Id:        "12345678-1234-1234-1234-123456789abc",
		UserId:    99,
		Text:      "private",
		Model:     "eleven-v4",
		VoiceId:   "v",
		CreatedAt: 1,
	}))

	context, recorder := voiceHistoryRequest(http.MethodGet, "/api/user/voice-generations/12345678-1234-1234-1234-123456789abc/audio", bytes.NewBuffer(nil), "")
	context.Params = gin.Params{{Key: "id", Value: "12345678-1234-1234-1234-123456789abc"}}
	GetVoiceGenerationAudio(context)
	context.Writer.WriteHeaderNow()
	assert.Equal(t, http.StatusNotFound, recorder.Code)
}
