package controller

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupGetUserGroupsDB(t *testing.T) *gorm.DB {
	t.Helper()
	gin.SetMode(gin.TestMode)
	previousRedis := common.RedisEnabled
	previousMaster := common.IsMasterNode
	previousDB := model.DB
	previousLogDB := model.LOG_DB
	common.RedisEnabled = false
	common.IsMasterNode = false

	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)

	// These cases rewrite the process-wide group tables (a "default" group is
	// removed on purpose), so snapshot them: leaving the rewrite behind makes
	// later tests in the same package see a site without a default group.
	savedGroups := setting.UserUsableGroups2JSONString()
	savedRatios, savedSpecial := ratio_setting.GroupRatio2JSONString(), ratio_setting.GroupGroupRatio2JSONString()
	savedSpecialGroups := ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup.ReadAll()

	model.DB = db
	model.LOG_DB = db
	common.SetDatabaseTypes(common.DatabaseTypeSQLite, common.DatabaseTypeSQLite)
	// Column quoting is initialised behind InitLogDB; without it the shared
	// "group" column name is empty and every user lookup fails.
	require.NoError(t, model.InitLogDB())
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.VoiceTeam{}, &model.VoiceTeamMember{}, &model.UserVoiceEntitlement{}))

	t.Cleanup(func() {
		model.DB = previousDB
		model.LOG_DB = previousLogDB
		common.RedisEnabled = previousRedis
		common.IsMasterNode = previousMaster
		require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(savedGroups))
		require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(savedRatios))
		require.NoError(t, ratio_setting.UpdateGroupGroupRatioByJSONString(savedSpecial))
		special := ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup
		special.Clear()
		special.AddAll(savedSpecialGroups)
		assert.NoError(t, sqlDB.Close())
	})
	return db
}

// GetUserGroups feeds the key-creation dropdown, so a member must never be
// offered their own 会员 group: it carries the discount but has no voice
// channels, and a key created in it cannot synthesize speech.
func TestGetUserGroupsHidesPrivateOwnGroupButKeepsDiscount(t *testing.T) {
	db := setupGetUserGroupsDB(t)
	require.NoError(t, db.Create(&model.User{Id: 1, Username: "member", Group: "会员", AffCode: "GG1"}).Error)

	require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(
		`{"语音-官方":"官方通道","语音-第三方":"清仓免费","生图":"按次计费"}`))
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(
		`{"语音-官方":0.36,"语音-第三方":0,"会员":1,"生图":1}`))
	require.NoError(t, ratio_setting.UpdateGroupGroupRatioByJSONString(
		`{"会员":{"语音-官方":0.324}}`))
	ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup.Set("会员",
		map[string]string{"语音-官方": "语音合成 · 会员 9 折（已充值专享）"})

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Set("id", 1)
	GetUserGroups(c)

	var body struct {
		Success bool `json:"success"`
		Data    map[string]struct {
			Ratio any    `json:"ratio"`
			Desc  string `json:"desc"`
		} `json:"data"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &body))
	require.True(t, body.Success)

	assert.NotContains(t, body.Data, "会员", "会员 must stay out of the key dropdown")
	assert.Contains(t, body.Data, "生图")
	assert.NotContains(t, body.Data, "语音-第三方")
	official, ok := body.Data["语音-官方"]
	require.True(t, ok)
	assert.Equal(t, 0.324, official.Ratio, "members keep the 9折 rate on 语音-官方")
	assert.Equal(t, 2, len(body.Data))
}

func TestGetUserGroupsIncludesElevenLabsOnlyForActivePackageOrEntitlement(t *testing.T) {
	db := setupGetUserGroupsDB(t)
	now := common.GetTimestamp()
	for id := 1; id <= 4; id++ {
		require.NoError(t, db.Create(&model.User{Id: id, Username: fmt.Sprintf("voice-user-%d", id), AffCode: fmt.Sprintf("VU%d", id)}).Error)
	}
	require.NoError(t, db.Create(&model.VoiceTeam{
		Id: 1, Size: 1, LeaderId: 1, Status: model.VoiceTeamStatusActive, InviteCode: "active-team",
		StartTime: now - 60, EndTime: now + 3600, KeyId: "package-account",
	}).Error)
	require.NoError(t, db.Create(&model.VoiceTeamMember{TeamId: 1, UserId: 1, JoinedAt: now}).Error)
	require.NoError(t, db.Create(&model.VoiceTeam{
		Id: 2, Size: 1, LeaderId: 3, Status: model.VoiceTeamStatusActive,
		StartTime: now - 3600, EndTime: now - 1,
	}).Error)
	require.NoError(t, db.Create(&model.VoiceTeamMember{TeamId: 2, UserId: 3, JoinedAt: now - 3600}).Error)
	require.NoError(t, db.Create(&model.UserVoiceEntitlement{
		UserId: 4, TokenId: 1, Enabled: true, ExpiresAt: now + 3600,
	}).Error)

	for _, tc := range []struct {
		userId  int
		allowed bool
	}{{1, true}, {2, false}, {3, false}, {4, true}} {
		assert.Equal(t, tc.allowed, voiceGroupAllowed(tc.userId, "", model.ElevenLabsCloneGroup), "user %d", tc.userId)
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Set("id", tc.userId)
		c.Request = httptest.NewRequest("GET", "/api/user/groups?include_voice=1", nil)
		GetUserGroups(c)
		var body struct {
			Data map[string]any `json:"data"`
		}
		require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &body))
		_, visible := body.Data[model.ElevenLabsCloneGroup]
		assert.Equal(t, tc.allowed, visible, "dropdown user %d", tc.userId)
	}
}

func TestGetUserGroupsKeepsPublicOwnGroup(t *testing.T) {
	db := setupGetUserGroupsDB(t)
	require.NoError(t, db.Create(&model.User{Id: 2, Username: "plain", Group: "语音-官方", AffCode: "GG2"}).Error)

	require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(
		`{"语音-官方":"官方通道","语音-第三方":"清仓免费","生图":"按次计费"}`))
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(
		`{"语音-官方":0.36,"语音-第三方":0,"会员":1,"生图":1}`))

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Set("id", 2)
	GetUserGroups(c)

	var body struct {
		Data map[string]struct {
			Ratio any `json:"ratio"`
		} `json:"data"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &body))
	assert.Len(t, body.Data, 2)
	assert.Contains(t, body.Data, "语音-官方")
	assert.NotContains(t, body.Data, "语音-第三方")
	assert.Equal(t, 0.36, body.Data["语音-官方"].Ratio)
}
