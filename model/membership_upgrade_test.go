package model

import (
	"fmt"
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupMembershipUpgradeTestDB(t *testing.T) *gorm.DB {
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
	require.NoError(t, db.AutoMigrate(&User{}, &Token{}))
	return db
}

func TestUpgradeUsersToGroupOnlyMovesSourceGroupsAboveThreshold(t *testing.T) {
	db := setupMembershipUpgradeTestDB(t)

	users := []User{
		// Reached the threshold on a storefront group: upgraded.
		{Username: "official-heavy", Group: "语音-官方", UsedQuota: 5_000_000},
		{Username: "thirdparty-heavy", Group: "语音-第三方", UsedQuota: 9_000_000},
		// Below the threshold: untouched.
		{Username: "official-light", Group: "语音-官方", UsedQuota: 4_999_999},
		// Above the threshold but not a storefront group: untouched, because a
		// group-pinned token would lose its channel if the group changed.
		{Username: "internal", Group: "对话", UsedQuota: 50_000_000},
		{Username: "legacy-gemini", Group: "Gemini按量", UsedQuota: 50_000_000},
		// Already upgraded: nothing to do.
		{Username: "already-member", Group: "会员", UsedQuota: 50_000_000},
	}
	for i := range users {
		users[i].Id = i + 1
		users[i].Password = "unused-test"
		users[i].AffCode = fmt.Sprintf("MU%d", i+1)
		require.NoError(t, db.Create(&users[i]).Error)
	}

	upgraded, err := UpgradeUsersToGroup([]string{"语音-官方", "语音-第三方"}, "会员", 5_000_000)
	require.NoError(t, err)
	assert.EqualValues(t, 2, upgraded)

	want := map[string]string{
		"official-heavy":   "会员",
		"thirdparty-heavy": "会员",
		"official-light":   "语音-官方",
		"internal":         "对话",
		"legacy-gemini":    "Gemini按量",
		"already-member":   "会员",
	}
	for username, group := range want {
		var got User
		require.NoError(t, db.Where("username = ?", username).First(&got).Error)
		assert.Equal(t, group, got.Group, "group of %s", username)
	}

	// Idempotent: a second sweep changes nothing.
	again, err := UpgradeUsersToGroup([]string{"语音-官方", "语音-第三方"}, "会员", 5_000_000)
	require.NoError(t, err)
	assert.EqualValues(t, 0, again)
}

func TestUpgradeUsersToGroupPinsUngroupedTokensToTheOldGroup(t *testing.T) {
	db := setupMembershipUpgradeTestDB(t)
	require.NoError(t, db.Create(&User{Id: 1, Username: "heavy", Group: "语音-官方", UsedQuota: 5_000_000, AffCode: "MUt1"}).Error)
	require.NoError(t, db.Create(&User{Id: 2, Username: "light", Group: "语音-官方", UsedQuota: 1, AffCode: "MUt2"}).Error)
	tokens := []Token{
		// Followed the owner's group: pinned to the group the owner leaves.
		{Id: 1, UserId: 1, Key: "mu-heavy-ungrouped", Name: "ungrouped"},
		// Already pinned elsewhere: untouched.
		{Id: 2, UserId: 1, Key: "mu-heavy-image", Name: "image", Group: "生图"},
		// Owner below the threshold keeps following the user group.
		{Id: 3, UserId: 2, Key: "mu-light-ungrouped", Name: "light"},
	}
	for i := range tokens {
		require.NoError(t, db.Create(&tokens[i]).Error)
	}

	upgraded, err := UpgradeUsersToGroup([]string{"语音-官方", "语音-第三方"}, "会员", 5_000_000)
	require.NoError(t, err)
	assert.EqualValues(t, 1, upgraded)

	want := map[int]string{1: "语音-官方", 2: "生图", 3: ""}
	for id, group := range want {
		var got Token
		require.NoError(t, db.First(&got, id).Error)
		assert.Equal(t, group, got.Group, "group of token %d", id)
	}
	var owner User
	require.NoError(t, db.First(&owner, 1).Error)
	assert.Equal(t, "会员", owner.Group)
}

func TestUpgradeUsersToGroupIgnoresEmptyInputs(t *testing.T) {
	db := setupMembershipUpgradeTestDB(t)
	require.NoError(t, db.Create(&User{Id: 1, Username: "heavy", Group: "语音-官方", UsedQuota: 10_000_000, AffCode: "MUe"}).Error)

	for _, tc := range []struct {
		name      string
		groups    []string
		target    string
		threshold int
	}{
		{name: "no source groups", groups: nil, target: "会员", threshold: 1},
		{name: "no target", groups: []string{"语音-官方"}, target: "", threshold: 1},
		{name: "no threshold", groups: []string{"语音-官方"}, target: "会员", threshold: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upgraded, err := UpgradeUsersToGroup(tc.groups, tc.target, tc.threshold)
			require.NoError(t, err)
			assert.EqualValues(t, 0, upgraded)
		})
	}
}
