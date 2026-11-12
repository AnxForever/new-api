package controller

import (
	"bytes"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service/assistant"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var assistantSupportTestUserID atomic.Int64

// The assistant package keeps in-memory quota counters keyed by user id for the
// whole test process, so every support case gets its own id instead of reusing
// the auto-increment id shared by other controller tests.
func setupAssistantSupportTest(t *testing.T) (*model.User, string) {
	t.Helper()
	db, _ := setupAssistantTest(t)
	require.NoError(t, db.AutoMigrate(&model.AssistantFeedback{}, &model.AssistantSupportTicket{}))
	require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{
		"assistant_setting.support_enabled":          "true",
		"assistant_setting.support_cooldown_minutes": "10",
	}))
	user := &model.User{Id: 900000 + int(assistantSupportTestUserID.Add(1)), Username: fmt.Sprintf("assistant-support-%d", assistantSupportTestUserID.Load()),
		Password: "unused-password", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", AuthVersion: 1,
		AffCode: fmt.Sprintf("ASU%d", assistantSupportTestUserID.Load())}
	require.NoError(t, db.Create(user).Error)
	root := t.TempDir()
	t.Setenv("ASSISTANT_SUPPORT_DIR", root)
	return user, root
}

func supportJSONContext(method, path, body string, userID int) (*gin.Context, *httptest.ResponseRecorder) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(method, path, strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("id", userID)
	c.Set("session_id", "assistant-support-session")
	c.Set("auth_version", int64(1))
	c.Set("session_version", int64(1))
	return c, recorder
}

func supportMultipartBody(t *testing.T, fields map[string]string, images [][]byte) (string, []byte) {
	t.Helper()
	var buffer bytes.Buffer
	writer := multipart.NewWriter(&buffer)
	for key, value := range fields {
		require.NoError(t, writer.WriteField(key, value))
	}
	for index, image := range images {
		part, err := writer.CreateFormFile("images", fmt.Sprintf("shot-%d.png", index))
		require.NoError(t, err)
		_, err = part.Write(image)
		require.NoError(t, err)
	}
	require.NoError(t, writer.Close())
	return writer.FormDataContentType(), buffer.Bytes()
}

func supportTicketContext(t *testing.T, userID int, fields map[string]string, images [][]byte) (*gin.Context, *httptest.ResponseRecorder) {
	t.Helper()
	contentType, body := supportMultipartBody(t, fields, images)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/assistant/support/tickets", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", contentType)
	c.Set("id", userID)
	c.Set("session_id", "assistant-support-session")
	c.Set("auth_version", int64(1))
	c.Set("session_version", int64(1))
	return c, recorder
}

var supportTestPNG = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89")

func TestAssistantFeedbackIsIdempotentPerTurn(t *testing.T) {
	user, _ := setupAssistantSupportTest(t)

	c, recorder := supportJSONContext(http.MethodPost, "/api/assistant/feedback",
		`{"turn_id":"turn-1","verdict":"solved","question":"how do I clone a voice?","answer":"open voice studio"}`, user.Id)
	SubmitAssistantFeedback(c)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())

	// Clicking again revises the verdict instead of adding a second row.
	c, recorder = supportJSONContext(http.MethodPost, "/api/assistant/feedback",
		`{"turn_id":"turn-1","verdict":"unsolved","question":"","answer":""}`, user.Id)
	SubmitAssistantFeedback(c)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())

	var rows []model.AssistantFeedback
	require.NoError(t, model.DB.Where("user_id = ? AND turn_id = ?", user.Id, "turn-1").Find(&rows).Error)
	require.Len(t, rows, 1)
	assert.Equal(t, model.AssistantFeedbackVerdictUnsolved, rows[0].Verdict)
	assert.Equal(t, "how do I clone a voice?", rows[0].Question, "an empty question must not erase the stored one")
	assert.Equal(t, "open voice studio", rows[0].Answer)

	c, recorder = supportJSONContext(http.MethodPost, "/api/assistant/feedback",
		`{"turn_id":"turn-1","verdict":"maybe"}`, user.Id)
	SubmitAssistantFeedback(c)
	assert.Equal(t, http.StatusBadRequest, recorder.Code, "the verdict must be allow-listed")
}

func TestAssistantSupportTicketDeduplicatesOpenTicket(t *testing.T) {
	user, _ := setupAssistantSupportTest(t)

	c, recorder := supportTicketContext(t, user.Id,
		map[string]string{"question": "OpenAI compatible TTS returns 401"}, [][]byte{supportTestPNG})
	CreateSupportTicket(c)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())
	var first struct {
		Success bool `json:"success"`
		Data    struct {
			TicketID      string `json:"ticket_id"`
			Deduped       bool   `json:"deduped"`
			CooldownUntil int64  `json:"cooldown_until"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &first))
	require.True(t, first.Success)
	require.NotEmpty(t, first.Data.TicketID)
	assert.False(t, first.Data.Deduped)
	assert.Greater(t, first.Data.CooldownUntil, time.Now().Unix())

	c, recorder = supportTicketContext(t, user.Id,
		map[string]string{"question": "still failing after resetting the key"}, [][]byte{supportTestPNG})
	CreateSupportTicket(c)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())
	var second struct {
		Data struct {
			TicketID string `json:"ticket_id"`
			Deduped  bool   `json:"deduped"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &second))
	assert.True(t, second.Data.Deduped, "a second report must join the open ticket")
	assert.Equal(t, first.Data.TicketID, second.Data.TicketID)

	var tickets []model.AssistantSupportTicket
	require.NoError(t, model.DB.Where("user_id = ?", user.Id).Find(&tickets).Error)
	require.Len(t, tickets, 1)
	assert.Contains(t, tickets[0].Question, "OpenAI compatible TTS returns 401")
	assert.Contains(t, tickets[0].Question, "still failing after resetting the key")
	assert.Contains(t, tickets[0].Question, "\n\n---\n\n")
	assert.Len(t, decodeSupportAttachments(tickets[0].Attachments), 2)
}

func TestAssistantSupportAttachmentRejectsEscapedPaths(t *testing.T) {
	_, root := setupAssistantSupportTest(t)
	rel, err := assistant.SaveSupportImage(41, "image/png", supportTestPNG)
	require.NoError(t, err)
	now := time.Now().Unix()

	cases := []struct {
		name        string
		attachments string
		index       string
		status      int
	}{
		{"valid", encodeSupportAttachments([]string{rel}), "0", http.StatusOK},
		{"traversal", encodeSupportAttachments([]string{"../" + rel}), "0", http.StatusNotFound},
		{"absolute", encodeSupportAttachments([]string{root + "/41/evil.png"}), "0", http.StatusNotFound},
		{"out_of_range", encodeSupportAttachments([]string{rel}), "9", http.StatusNotFound},
		{"not_an_index", encodeSupportAttachments([]string{rel}), "abc", http.StatusNotFound},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			ticket := &model.AssistantSupportTicket{
				Id: uuid.NewString(), UserId: 41, Status: model.AssistantTicketStatusOpen,
				Question: "q", Attachments: test.attachments, CreatedAt: now, UpdatedAt: now,
			}
			require.NoError(t, model.CreateAssistantSupportTicket(ticket))
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodGet, "/api/assistant/support/tickets/x/attachments/0", nil)
			c.Params = gin.Params{{Key: "id", Value: ticket.Id}, {Key: "index", Value: test.index}}
			GetAssistantSupportAttachment(c)
			assert.Equal(t, test.status, recorder.Code, recorder.Body.String())
			if test.status == http.StatusOK {
				assert.Equal(t, supportTestPNG, recorder.Body.Bytes())
			}
		})
	}

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/assistant/support/tickets/missing/attachments/0", nil)
	c.Params = gin.Params{{Key: "id", Value: uuid.NewString()}, {Key: "index", Value: "0"}}
	GetAssistantSupportAttachment(c)
	assert.Equal(t, http.StatusNotFound, recorder.Code)
}

func TestAssistantSupportResolveTransitionsOnce(t *testing.T) {
	user, _ := setupAssistantSupportTest(t)
	now := time.Now().Unix()
	ticket := &model.AssistantSupportTicket{
		Id: uuid.NewString(), UserId: user.Id, Status: model.AssistantTicketStatusOpen,
		Question: "q", CreatedAt: now, UpdatedAt: now,
	}
	require.NoError(t, model.CreateAssistantSupportTicket(ticket))

	resolve := func(id string) *httptest.ResponseRecorder {
		c, recorder := supportJSONContext(http.MethodPost, "/api/assistant/support/tickets/"+id+"/resolve",
			`{"resolution":"open Voice Studio and click Clone voice"}`, user.Id)
		c.Params = gin.Params{{Key: "id", Value: id}}
		ResolveAssistantSupportTicket(c)
		return recorder
	}

	recorder := resolve(ticket.Id)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())

	stored, err := model.GetAssistantSupportTicket(ticket.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AssistantTicketStatusResolved, stored.Status)
	assert.Equal(t, "open Voice Studio and click Clone voice", stored.Resolution)
	assert.Equal(t, user.Id, stored.ResolvedBy)
	assert.NotZero(t, stored.ResolvedAt)

	assert.Equal(t, http.StatusConflict, resolve(ticket.Id).Code, "a second resolve must not overwrite the first")
	assert.Equal(t, http.StatusNotFound, resolve(uuid.NewString()).Code, "an unknown id is not the same as an already resolved ticket")
}

func TestAssistantChatCooldownDoesNotConsumeQuota(t *testing.T) {
	user, _ := setupAssistantSupportTest(t)
	assistant.SetSupportCooldown(t.Context(), user.Id, 10)

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/assistant/chat", strings.NewReader(`{"messages":[{"role":"user","content":"any update?"}]}`))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("id", user.Id)
	c.Set("session_id", "assistant-support-session")
	c.Set("auth_version", int64(1))
	c.Set("session_version", int64(1))
	AssistantChat(c)

	require.Equal(t, http.StatusOK, recorder.Code)
	assert.Contains(t, recorder.Header().Get("Content-Type"), "text/event-stream")
	assert.Contains(t, recorder.Body.String(), "event: meta")
	assert.Contains(t, recorder.Body.String(), assistantSupportCooldownMessage)
	assert.Contains(t, recorder.Body.String(), `"finish_reason":"support_cooldown"`)

	usage, err := assistant.AcquireDaily(t.Context(), user.Id, assistant_setting.GetSetting().Normalized().DailyLimit)
	require.NoError(t, err)
	require.True(t, usage.Allowed)
	assert.Equal(t, 1, usage.Used, "the cooldown reply must not spend the daily budget")
}
