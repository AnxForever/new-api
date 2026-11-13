package model

import (
	"fmt"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupAssistantTurnTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	previous := DB
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() {
		DB = previous
		assert.NoError(t, sqlDB.Close())
	})
	DB = db
	require.NoError(t, db.AutoMigrate(&User{}, &AssistantTurn{}, &AssistantFeedback{}))
	return db
}

func createAssistantTurnTestUser(t *testing.T, db *gorm.DB, id int, username string) *User {
	t.Helper()
	user := &User{
		Id: id, Username: username, Password: "unused-test",
		Role: common.RoleCommonUser, Status: common.UserStatusEnabled,
		Group: "default", AuthVersion: 1, AffCode: fmt.Sprintf("ATU%d", id),
	}
	require.NoError(t, db.Create(user).Error)
	return user
}

func TestListAssistantTurnsOrderAndPagination(t *testing.T) {
	db := setupAssistantTurnTestDB(t)
	user := createAssistantTurnTestUser(t, db, 1, "alice")
	now := time.Now().Unix()
	turns := []AssistantTurn{
		{UserId: user.Id, TurnId: "t1", Question: "q1", Answer: "a1", FinishReason: "stop", CreatedAt: now - 300},
		{UserId: user.Id, TurnId: "t2", Question: "q2", Answer: "a2", FinishReason: "stop", CreatedAt: now - 200},
		{UserId: user.Id, TurnId: "t3", Question: "q3", Answer: "a3", FinishReason: "stop", CreatedAt: now - 100},
	}
	require.NoError(t, db.Create(&turns).Error)

	rows, total, err := ListAssistantTurns(AssistantTurnFilter{}, 0, 2)
	require.NoError(t, err)
	assert.Equal(t, int64(3), total)
	require.Len(t, rows, 2)
	assert.Equal(t, "t3", rows[0].TurnId)
	assert.Equal(t, "t2", rows[1].TurnId)

	rows, _, err = ListAssistantTurns(AssistantTurnFilter{}, 2, 2)
	require.NoError(t, err)
	require.Len(t, rows, 1)
	assert.Equal(t, "t1", rows[0].TurnId)

	// A non-positive or oversized limit is clamped instead of returning nothing.
	rows, _, err = ListAssistantTurns(AssistantTurnFilter{}, 0, 500)
	require.NoError(t, err)
	assert.Len(t, rows, 3)
}

func TestListAssistantTurnsFilters(t *testing.T) {
	db := setupAssistantTurnTestDB(t)
	alice := createAssistantTurnTestUser(t, db, 1, "alice")
	bob := createAssistantTurnTestUser(t, db, 2, "bob")
	turns := []AssistantTurn{
		{UserId: alice.Id, TurnId: "a1", ConversationId: "conv-a", Question: "q", Answer: "a", FinishReason: "stop", CreatedAt: 100},
		{UserId: alice.Id, TurnId: "a2", ConversationId: "conv-b", Question: "q", Answer: "a", FinishReason: "error", CreatedAt: 200},
		{UserId: bob.Id, TurnId: "b1", ConversationId: "conv-a", Question: "q", Answer: "a", FinishReason: "stop", CreatedAt: 300},
	}
	require.NoError(t, db.Create(&turns).Error)

	rows, total, err := ListAssistantTurns(AssistantTurnFilter{UserID: alice.Id}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(2), total)
	assert.Len(t, rows, 2)

	rows, total, err = ListAssistantTurns(AssistantTurnFilter{ConversationID: "conv-a"}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(2), total)
	assert.Len(t, rows, 2)

	_, total, err = ListAssistantTurns(AssistantTurnFilter{FinishReason: "error"}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(1), total)

	// Bounds are inclusive.
	rows, total, err = ListAssistantTurns(AssistantTurnFilter{StartTimestamp: 200, EndTimestamp: 300}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(2), total)
	assert.Equal(t, "b1", rows[0].TurnId)
}

func TestListAssistantTurnsKeywordIsLiteralAndCaseInsensitive(t *testing.T) {
	db := setupAssistantTurnTestDB(t)
	user := createAssistantTurnTestUser(t, db, 1, "alice")
	now := time.Now().Unix()
	turns := []AssistantTurn{
		{UserId: user.Id, TurnId: "percent", Question: "Disk is 100% full", Answer: "a", FinishReason: "stop", CreatedAt: now},
		{UserId: user.Id, TurnId: "plain", Question: "Disk has 100 files", Answer: "a", FinishReason: "stop", CreatedAt: now},
		{UserId: user.Id, TurnId: "underscore", Question: "File 100_name", Answer: "a", FinishReason: "stop", CreatedAt: now},
		{UserId: user.Id, TurnId: "bang", Question: "Hello!World", Answer: "a", FinishReason: "stop", CreatedAt: now},
	}
	require.NoError(t, db.Create(&turns).Error)

	rows, total, err := ListAssistantTurns(AssistantTurnFilter{Keyword: "100%"}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(1), total)
	require.Len(t, rows, 1)
	assert.Equal(t, "percent", rows[0].TurnId, "percent must match literally, not as a wildcard")

	rows, total, err = ListAssistantTurns(AssistantTurnFilter{Keyword: "100_"}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(1), total)
	require.Len(t, rows, 1)
	assert.Equal(t, "underscore", rows[0].TurnId)

	rows, total, err = ListAssistantTurns(AssistantTurnFilter{Keyword: "hello!world"}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(1), total)
	require.Len(t, rows, 1)
	assert.Equal(t, "bang", rows[0].TurnId)
}

func TestListAssistantTurnsJoinsFeedbackAndUser(t *testing.T) {
	db := setupAssistantTurnTestDB(t)
	alice := createAssistantTurnTestUser(t, db, 1, "alice")
	bob := createAssistantTurnTestUser(t, db, 2, "bob")
	now := time.Now().Unix()
	turns := []AssistantTurn{
		{UserId: alice.Id, TurnId: "shared", Question: "q", Answer: "a", FinishReason: "stop", CreatedAt: now - 20},
		{UserId: alice.Id, TurnId: "unrated", Question: "q", Answer: "a", FinishReason: "stop", CreatedAt: now - 10},
		{UserId: bob.Id, TurnId: "shared", Question: "q", Answer: "a", FinishReason: "stop", CreatedAt: now},
	}
	require.NoError(t, db.Create(&turns).Error)
	require.NoError(t, db.Create(&AssistantFeedback{
		Id: "feedback-1", UserId: alice.Id, TurnId: "shared", Verdict: AssistantFeedbackVerdictSolved,
		CreatedAt: now, UpdatedAt: now,
	}).Error)

	rows, total, err := ListAssistantTurns(AssistantTurnFilter{Verdict: AssistantFeedbackVerdictSolved}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(1), total)
	require.Len(t, rows, 1)
	assert.Equal(t, alice.Id, rows[0].UserId, "the feedback joins on user and turn, not turn alone")
	assert.Equal(t, "alice", rows[0].Username)
	assert.Equal(t, AssistantFeedbackVerdictSolved, rows[0].FeedbackVerdict)

	rows, total, err = ListAssistantTurns(AssistantTurnFilter{Verdict: AssistantTurnVerdictNone}, 0, 20)
	require.NoError(t, err)
	assert.Equal(t, int64(2), total)
	for _, row := range rows {
		assert.Empty(t, row.FeedbackVerdict)
	}
}
