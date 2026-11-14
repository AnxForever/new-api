package controller

import (
	"bytes"
	"fmt"
	"maps"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service/assistant"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

var assistantSupportTestUserID atomic.Int64

type mySupportTicketPage struct {
	Success bool `json:"success"`
	Data    struct {
		Page     int                                `json:"page"`
		PageSize int                                `json:"page_size"`
		Total    int                                `json:"total"`
		Items    []model.AssistantSupportTicketView `json:"items"`
	} `json:"data"`
}

func setupMySupportReadDatabase(t *testing.T, kind, dsn string) *gorm.DB {
	t.Helper()
	db, _ := newAuditTestDatabase(t, kind, dsn)
	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousMain, previousLog := common.MainDatabaseType(), common.LogDatabaseType()
	pool, err := db.DB()
	require.NoError(t, err)
	if kind == "sqlite" {
		pool.SetMaxOpenConns(1)
	}
	t.Cleanup(func() {
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousMain, previousLog)
		require.NoError(t, pool.Close())
	})
	dbType := common.DatabaseTypePostgreSQL
	versionSQL := "SELECT version()"
	if kind == "sqlite" {
		dbType, versionSQL = common.DatabaseTypeSQLite, "SELECT sqlite_version()"
	} else if kind == "mysql" {
		dbType = common.DatabaseTypeMySQL
	}
	common.SetDatabaseTypes(dbType, dbType)
	model.DB, model.LOG_DB = db, db
	var version string
	require.NoError(t, db.Raw(versionSQL).Scan(&version).Error)
	t.Logf("support read database runtime: %s", version)
	require.NoError(t, db.AutoMigrate(&model.AssistantSupportTicket{}))
	return db
}

func mySupportRead(t *testing.T, userID int, path, id string) *httptest.ResponseRecorder {
	t.Helper()
	c, response := supportJSONContext(http.MethodGet, path, "", userID)
	if id != "" {
		c.Params = gin.Params{{Key: "id", Value: id}}
		GetMyAssistantSupportTicket(c)
	} else {
		ListMyAssistantSupportTickets(c)
	}
	return response
}

func TestMyAssistantSupportTicketReadDatabaseMatrix(t *testing.T) {
	for _, engine := range []struct{ name, env string }{
		{"sqlite", ""}, {"mysql", "TEST_MYSQL_DSN"}, {"postgres", "TEST_POSTGRES_DSN"},
	} {
		t.Run(engine.name, func(t *testing.T) {
			dsn := os.Getenv(engine.env)
			if engine.env != "" && dsn == "" {
				t.Skip("set " + engine.env + " to a disposable loopback database")
			}
			db := setupMySupportReadDatabase(t, engine.name, dsn)
			const ownerID, otherID = 101, 202
			credential := "sk-" + strings.Repeat("x", 24)
			tickets := []model.AssistantSupportTicket{
				{Id: "own-open", UserId: ownerID, Status: model.AssistantTicketStatusOpen, Question: "Question awaiting reply", Resolution: "unpublished operator draft", ResolvedAt: 900, CreatedAt: 100, UpdatedAt: 100},
				{Id: "own-reply-z", UserId: ownerID, Status: model.AssistantTicketStatusResolved, Question: "Question with " + credential, Resolution: "The operator reply contains " + credential, CreatedAt: 50, UpdatedAt: 300, ResolvedAt: 300, ResolvedBy: otherID, AnswerSnapshot: "internal answer", Sources: "internal sources", Attachments: "/private/support/screenshot.png"},
				{Id: "own-reply-a", UserId: ownerID, Status: model.AssistantTicketStatusResolved, Question: "Older reply", Resolution: "Published reply", CreatedAt: 200, UpdatedAt: 300, ResolvedAt: 300},
				{Id: "foreign-ticket", UserId: otherID, Status: model.AssistantTicketStatusResolved, Question: "private foreign question", Resolution: "private foreign reply", CreatedAt: 400, UpdatedAt: 400},
				{Id: "orphan-ticket", UserId: 0, Status: model.AssistantTicketStatusResolved, Question: "unscoped row", CreatedAt: 400, UpdatedAt: 400},
			}
			require.NoError(t, db.Create(&tickets).Error)
			// This feature adds no schema: repeated startup migration keeps
			// existing operator records and all their internal fields unchanged.
			require.NoError(t, db.AutoMigrate(&model.AssistantSupportTicket{}))

			first := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets?page_size=1&user_id=202", "")
			require.Equal(t, http.StatusOK, first.Code, first.Body.String())
			var page mySupportTicketPage
			require.NoError(t, common.Unmarshal(first.Body.Bytes(), &page))
			require.True(t, page.Success)
			assert.Equal(t, 3, page.Data.Total)
			require.Len(t, page.Data.Items, 1)
			assert.Equal(t, "own-reply-z", page.Data.Items[0].Id, "new replies come before newer unanswered questions")
			assert.Contains(t, page.Data.Items[0].Question, "[redacted]")
			assert.Contains(t, page.Data.Items[0].Resolution, "[redacted]")
			assert.NotContains(t, first.Body.String(), credential)
			assert.NotContains(t, first.Body.String(), "private foreign")

			second := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets?p=2&page_size=1", "")
			require.NoError(t, common.Unmarshal(second.Body.Bytes(), &page))
			require.Len(t, page.Data.Items, 1)
			assert.Equal(t, "own-reply-a", page.Data.Items[0].Id, "equal timestamps have a stable id tie-breaker")

			open := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets?status=open", "")
			require.NoError(t, common.Unmarshal(open.Body.Bytes(), &page))
			assert.Equal(t, 1, page.Data.Total)
			require.Len(t, page.Data.Items, 1)
			assert.Empty(t, page.Data.Items[0].Resolution)
			assert.Zero(t, page.Data.Items[0].ResolvedAt)

			visible := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets/own-reply-z", "own-reply-z")
			require.Equal(t, http.StatusOK, visible.Code)
			var detail struct {
				Success bool           `json:"success"`
				Data    map[string]any `json:"data"`
			}
			require.NoError(t, common.Unmarshal(visible.Body.Bytes(), &detail))
			assert.True(t, detail.Success)
			assert.ElementsMatch(t, []string{"id", "status", "question", "resolution", "created_at", "updated_at", "resolved_at"}, slices.Collect(maps.Keys(detail.Data)))
			for _, field := range []string{"user_id", "resolved_by", "answer_snapshot", "sources", "attachments"} {
				assert.NotContains(t, visible.Body.String(), `"`+field+`"`)
			}
			assert.NotContains(t, visible.Body.String(), "/private/support")

			foreign := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets/foreign-ticket", "foreign-ticket")
			missing := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets/missing-ticket", "missing-ticket")
			require.Equal(t, http.StatusNotFound, foreign.Code)
			require.Equal(t, http.StatusNotFound, missing.Code)
			assert.JSONEq(t, missing.Body.String(), foreign.Body.String(), "object existence is not disclosed")

			empty := mySupportRead(t, 999, "/api/assistant/support/my-tickets", "")
			require.Equal(t, http.StatusOK, empty.Code)
			require.NoError(t, common.Unmarshal(empty.Body.Bytes(), &page))
			assert.Zero(t, page.Data.Total)
			assert.Equal(t, 20, page.Data.PageSize)
			require.NotNil(t, page.Data.Items, "empty pages use an array, not null")
			assert.Empty(t, page.Data.Items)

			for _, query := range []string{"status=invalid", "p=" + strconv.Itoa(int(^uint(0)>>1)) + "&page_size=100"} {
				response := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets?"+query, "")
				assert.Equal(t, http.StatusBadRequest, response.Code, response.Body.String())
			}
			negative := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets?p=-5&page_size=-5", "")
			require.NoError(t, common.Unmarshal(negative.Body.Bytes(), &page))
			assert.Equal(t, 1, page.Data.Page)
			assert.Equal(t, 20, page.Data.PageSize)
			large := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets?page_size=500", "")
			require.NoError(t, common.Unmarshal(large.Body.Bytes(), &page))
			assert.Equal(t, 100, page.Data.PageSize)

			_, _, err := model.ListUserAssistantSupportTickets(0, "", 0, 20)
			assert.Error(t, err, "model reads cannot silently remove the owner condition")
			_, err = model.GetUserAssistantSupportTicket(0, "orphan-ticket")
			assert.Error(t, err)

			resolved, err := model.ResolveAssistantSupportTicket("own-open", otherID, "The station operator has replied.", 500)
			require.NoError(t, err)
			require.True(t, resolved)
			published := mySupportRead(t, ownerID, "/api/assistant/support/my-tickets/own-open", "own-open")
			require.NoError(t, common.Unmarshal(published.Body.Bytes(), &detail))
			assert.Equal(t, model.AssistantTicketStatusResolved, detail.Data["status"])
			assert.Equal(t, "The station operator has replied.", detail.Data["resolution"])
			assert.EqualValues(t, 500, detail.Data["resolved_at"])
			stored, err := model.GetAssistantSupportTicket("own-reply-z")
			require.NoError(t, err)
			assert.Equal(t, "internal answer", stored.AnswerSnapshot, "user reads leave the operator record intact")
		})
	}
}

func TestMyAssistantSupportTicketsRequireOwnedDashboardSession(t *testing.T) {
	admin, legacy := setupAccessTokenAudit(t)
	require.NoError(t, model.DB.AutoMigrate(&model.AssistantSupportTicket{}))
	previousMemory := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = false
	t.Cleanup(func() { common.MemoryCacheEnabled = previousMemory })
	saved := map[string]string{}
	for key, value := range config.GlobalConfig.ExportAllConfigs() {
		if strings.HasPrefix(key, "assistant_setting.") {
			saved[key] = value
		}
	}
	t.Cleanup(func() { require.NoError(t, config.GlobalConfig.LoadFromDB(saved)) })
	require.NoError(t, config.GlobalConfig.LoadFromDB(map[string]string{
		"assistant_setting.enabled": "false", "assistant_setting.support_enabled": "false",
	}))
	owner := &model.User{Username: "support-history-owner", Password: "unused", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", AuthVersion: 1, AffCode: "support-history-owner"}
	other := &model.User{Username: "support-history-other", Password: "unused", Role: common.RoleCommonUser, Status: common.UserStatusEnabled, Group: "default", AuthVersion: 1, AffCode: "support-history-other"}
	require.NoError(t, model.DB.Create(owner).Error)
	require.NoError(t, model.DB.Create(other).Error)
	ownerIdentity, ownerJWT := createAccessTokenTestSession(t, owner.Id, "support-history-owner-session")
	_, adminJWT := createAccessTokenTestSession(t, admin.Id, "support-history-admin-session")
	_, otherJWT := createAccessTokenTestSession(t, other.Id, "support-history-other-session")
	tickets := []model.AssistantSupportTicket{
		{Id: "owner-ticket", UserId: owner.Id, Status: model.AssistantTicketStatusOpen, Question: "Owner question", CreatedAt: 100, UpdatedAt: 100},
		{Id: "admin-ticket", UserId: admin.Id, Status: model.AssistantTicketStatusResolved, Question: "Administrator's own question", Resolution: "Administrator's own reply", CreatedAt: 200, UpdatedAt: 200, ResolvedAt: 200},
		{Id: "other-ticket", UserId: other.Id, Status: model.AssistantTicketStatusOpen, Question: "Other account's private question", CreatedAt: 300, UpdatedAt: 300},
	}
	require.NoError(t, model.DB.Create(&tickets).Error)
	router := gin.New()
	userRoutes := router.Group("/api/assistant", middleware.DisableCache(), middleware.UserAuth())
	userRoutes.GET("/support/my-tickets", ListMyAssistantSupportTickets)
	userRoutes.GET("/support/my-tickets/:id", GetMyAssistantSupportTicket)
	adminRoutes := router.Group("/api/assistant/support", middleware.AdminAuth())
	adminRoutes.GET("/tickets", ListAssistantSupportTickets)
	adminRoutes.POST("/tickets/:id/resolve", ResolveAssistantSupportTicket)

	for _, path := range []string{"/api/assistant/support/my-tickets", "/api/assistant/support/my-tickets/owner-ticket"} {
		anonymous := accessTokenRequest(router, http.MethodGet, path, "", "", "")
		assert.Equal(t, http.StatusUnauthorized, anonymous.Code)
		assert.NotContains(t, anonymous.Body.String(), "Owner question")
		legacyUser, err := model.ValidateAccessToken(legacy)
		require.NoError(t, err)
		require.NotNil(t, legacyUser, "the legacy credential must be valid before the route's session policy rejects it")
		legacyResponse := accessTokenRequest(router, http.MethodGet, path, legacy, "", "")
		assert.Equal(t, http.StatusForbidden, legacyResponse.Code)
		assert.Contains(t, legacyResponse.Body.String(), "AUTH_SESSION_REQUIRED")
		assert.NotContains(t, legacyResponse.Body.String(), "Owner question")
	}
	pat, _ := createScopedAccessToken(t, owner.Id, time.Now().Add(time.Hour).Unix(), "profile:read")
	patResponse := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/my-tickets", pat, "", "")
	assert.Equal(t, http.StatusForbidden, patResponse.Code)
	assert.Contains(t, patResponse.Body.String(), "AUTH_SESSION_REQUIRED")

	list := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/my-tickets?user_id="+strconv.Itoa(other.Id), ownerJWT, "", "")
	require.Equal(t, http.StatusOK, list.Code, list.Body.String())
	assert.Contains(t, list.Header().Get("Cache-Control"), "no-store")
	var page mySupportTicketPage
	require.NoError(t, common.Unmarshal(list.Body.Bytes(), &page))
	assert.Equal(t, 1, page.Data.Total)
	require.Len(t, page.Data.Items, 1)
	assert.Equal(t, "owner-ticket", page.Data.Items[0].Id, "query parameters cannot change the authenticated owner")
	assert.NotContains(t, list.Body.String(), "Other account")

	adminOwn := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/my-tickets", adminJWT, "", "")
	require.Equal(t, http.StatusOK, adminOwn.Code)
	require.NoError(t, common.Unmarshal(adminOwn.Body.Bytes(), &page))
	assert.Equal(t, 1, page.Data.Total)
	require.Len(t, page.Data.Items, 1)
	assert.Equal(t, "admin-ticket", page.Data.Items[0].Id, "administrator role does not remove the owner scope on the user endpoint")

	for _, id := range []string{"admin-ticket", "other-ticket", "does-not-exist"} {
		response := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/my-tickets/"+id, ownerJWT, "", "")
		assert.Equal(t, http.StatusNotFound, response.Code)
		assert.Contains(t, response.Body.String(), "action_not_found")
		assert.NotContains(t, response.Body.String(), "Other account")
	}

	deniedAdminRead := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/tickets", ownerJWT, "", "")
	assert.Equal(t, http.StatusForbidden, deniedAdminRead.Code)
	all := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/tickets", adminJWT, "", "")
	require.Equal(t, http.StatusOK, all.Code)
	var allPage struct {
		Data struct {
			Total int `json:"total"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(all.Body.Bytes(), &allPage))
	assert.Equal(t, 3, allPage.Data.Total, "the existing administrator inbox keeps its scope")
	deniedResolve := accessTokenRequest(router, http.MethodPost, "/api/assistant/support/tickets/owner-ticket/resolve", ownerJWT, "", `{"resolution":"not an operator"}`)
	assert.Equal(t, http.StatusForbidden, deniedResolve.Code)
	resolved := accessTokenRequest(router, http.MethodPost, "/api/assistant/support/tickets/owner-ticket/resolve", adminJWT, "", `{"resolution":"Your support request has been handled."}`)
	require.Equal(t, http.StatusOK, resolved.Code, resolved.Body.String())
	readReply := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/my-tickets/owner-ticket", ownerJWT, "", "")
	require.Equal(t, http.StatusOK, readReply.Code)
	assert.Contains(t, readReply.Body.String(), "Your support request has been handled.")
	assert.Contains(t, readReply.Body.String(), `"status":"resolved"`)
	assert.NotContains(t, readReply.Body.String(), "resolved_by")

	// Handlers also fail closed if a future registration accidentally omits
	// middleware: a bare user id cannot substitute for a dashboard session.
	for _, handler := range []gin.HandlerFunc{ListMyAssistantSupportTickets, GetMyAssistantSupportTicket} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/assistant/support/my-tickets/owner-ticket", nil)
		c.Set("id", owner.Id)
		handler(c)
		assert.Equal(t, http.StatusUnauthorized, recorder.Code)
	}
	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", other.Id).Update("status", common.UserStatusDisabled).Error)
	disabled := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/my-tickets/other-ticket", otherJWT, "", "")
	assert.Equal(t, http.StatusUnauthorized, disabled.Code)
	assert.NotContains(t, disabled.Body.String(), "Other account")
	revoked, err := model.RevokeUserSession(owner.Id, ownerIdentity.SessionID, "support-history-test")
	require.NoError(t, err)
	require.True(t, revoked)
	revokedResponse := accessTokenRequest(router, http.MethodGet, "/api/assistant/support/my-tickets/owner-ticket", ownerJWT, "", "")
	assert.Equal(t, http.StatusUnauthorized, revokedResponse.Code)
	assert.NotContains(t, revokedResponse.Body.String(), "Owner question")
}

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

	var turn model.AssistantTurn
	require.NoError(t, model.DB.Where("user_id = ?", user.Id).Take(&turn).Error)
	assert.Equal(t, "support_cooldown", turn.FinishReason)
	assert.Equal(t, assistantSupportCooldownMessage, turn.Answer)
	assert.Equal(t, "any update?", turn.Question)
	assert.Equal(t, turn.TurnId, turn.ConversationId)
}

type transcriptPageResponse struct {
	Success bool `json:"success"`
	Data    struct {
		Page     int                      `json:"page"`
		PageSize int                      `json:"page_size"`
		Total    int                      `json:"total"`
		Items    []model.AssistantTurnRow `json:"items"`
	} `json:"data"`
}

func listTranscriptPage(t *testing.T, userID int, query string) transcriptPageResponse {
	t.Helper()
	c, recorder := supportJSONContext(http.MethodGet, "/api/assistant/support/transcripts?"+query, "", userID)
	ListAssistantTranscripts(c)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())
	var body transcriptPageResponse
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &body))
	require.True(t, body.Success)
	return body
}

func TestListAssistantTranscriptsFilters(t *testing.T) {
	user, _ := setupAssistantSupportTest(t)
	now := time.Now().Unix()
	turns := []model.AssistantTurn{
		{UserId: user.Id, TurnId: "turn-a", ConversationId: "conv-a", Question: "How do I create a key?", Answer: "Open the Keys page.", Sources: "[]", Tools: "[]", FinishReason: "stop", CreatedAt: now - 300},
		{UserId: user.Id, TurnId: "turn-b", ConversationId: "conv-a", Question: "Do 100 requests cost balance?", Answer: "Your balance is 10.", Sources: "[]", Tools: "[]", FinishReason: "stop", CreatedAt: now - 200},
		{UserId: user.Id, TurnId: "turn-c", ConversationId: "conv-b", Question: "Request failed with 100% errors", Answer: "Try again later.", Sources: "[]", Tools: "[]", FinishReason: "error", CreatedAt: now - 100},
	}
	require.NoError(t, model.DB.Create(&turns).Error)
	require.NoError(t, model.DB.Create(&model.AssistantFeedback{
		Id: uuid.NewString(), UserId: user.Id, TurnId: "turn-a", Verdict: model.AssistantFeedbackVerdictSolved,
		Question: "How do I create a key?", Answer: "Open the Keys page.", CreatedAt: now, UpdatedAt: now,
	}).Error)

	page := listTranscriptPage(t, user.Id, "verdict=solved")
	require.Equal(t, 1, page.Data.Total)
	require.Len(t, page.Data.Items, 1)
	assert.Equal(t, "turn-a", page.Data.Items[0].TurnId)
	assert.Equal(t, model.AssistantFeedbackVerdictSolved, page.Data.Items[0].FeedbackVerdict)
	assert.Equal(t, user.Username, page.Data.Items[0].Username)

	page = listTranscriptPage(t, user.Id, "conversation_id=conv-a")
	assert.Equal(t, 2, page.Data.Total)
	require.Len(t, page.Data.Items, 2)
	assert.Equal(t, "turn-b", page.Data.Items[0].TurnId, "newest turn first")
	assert.Equal(t, "turn-a", page.Data.Items[1].TurnId)

	assert.Equal(t, 1, listTranscriptPage(t, user.Id, "finish_reason=error").Data.Total)
	assert.Equal(t, 2, listTranscriptPage(t, user.Id, "verdict=none").Data.Total)
	assert.Equal(t, 1, listTranscriptPage(t, user.Id, "keyword=balance").Data.Total)
	// The percent sign is a literal in the keyword, not a wildcard.
	assert.Equal(t, 1, listTranscriptPage(t, user.Id, "keyword=100%25").Data.Total)
	assert.Equal(t, 2, listTranscriptPage(t, user.Id, fmt.Sprintf("start_timestamp=%d", now-250)).Data.Total)

	bad := []string{
		"verdict=maybe",
		"finish_reason=unknown",
		"conversation_id=../escape",
		fmt.Sprintf("start_timestamp=%d&end_timestamp=%d", now, now-3600),
		"start_timestamp=not-a-number",
	}
	for _, query := range bad {
		c, recorder := supportJSONContext(http.MethodGet, "/api/assistant/support/transcripts?"+query, "", user.Id)
		ListAssistantTranscripts(c)
		assert.Equal(t, http.StatusBadRequest, recorder.Code, query)
	}
}
