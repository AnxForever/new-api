package controller

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestReserveOfficialCloneSlotEnforcesElevenLabsEntitlement(t *testing.T) {
	db, _, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{
		Provider: "elevenlabs", SlotsUsed: 1, SlotLimit: 30, EditsUsed: 0, EditLimit: 30,
	})
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.UserVoiceEntitlement{}))
	require.NoError(t, db.Create(&model.User{
		Id: 7, Username: "eleven-user", AffCode: "eleven-aff", CreatedAt: model.OfficialCloneLegacyCutoff,
	}).Error)
	channel.Group = model.ElevenLabsCloneGroup

	_, err := reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "没有开通 11labs 权限")

	require.NoError(t, db.Create(&model.UserVoiceEntitlement{
		UserId: 7, TokenId: 1, QuotaLimit: 1000, CloneSlotLimit: 1,
		ExpiresAt: time.Now().Add(time.Hour).Unix(), Enabled: true,
	}).Error)
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 7, VoiceId: "private-one", Engine: model.VoiceEngineOfficial,
		Group: model.ElevenLabsCloneGroup, Status: model.VoiceStatusDone,
	}).Error)

	_, err = reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "克隆名额")

	require.NoError(t, db.Model(&model.UserVoiceEntitlement{}).Where("user_id = ?", 7).
		Update("clone_slot_limit", 2).Error)
	_, err = reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "")
	require.NoError(t, err)
}

func TestReserveOfficialCloneSlotScopesPackageEntitlementToPrivateRoute(t *testing.T) {
	db, _, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{
		Provider: "elevenlabs", SlotsUsed: 1, SlotLimit: 30, EditsUsed: 0, EditLimit: 30,
	})
	require.NoError(t, db.AutoMigrate(&model.User{}))
	require.NoError(t, db.Create(&model.User{
		Id: 7, Username: "package-user", AffCode: "package-aff", CreatedAt: model.OfficialCloneLegacyCutoff,
	}).Error)
	now := common.GetTimestamp()
	team := &model.VoiceTeam{
		Id: 1, Size: 2, LeaderId: 7, Status: model.VoiceTeamStatusActive,
		StartTime: now - 60, EndTime: now + 3600, CloneSlots: 30, MaxOps: 10,
	}
	require.NoError(t, db.Create(team).Error)
	require.NoError(t, db.Create(&model.VoiceTeamMember{TeamId: team.Id, UserId: 7, JoinedAt: now - 60}).Error)
	require.NoError(t, db.Create(&model.VoiceCloneOp{
		UserId: 7, Group: model.OfficialCloneGroup, VoiceId: "before-package", Kind: model.VoiceCloneOpCreate, CreatedAt: now - 3600,
	}).Error)
	channel.Group = model.ElevenLabsCloneGroup

	_, err := reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "team-1")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "专属官方账号还没分配好")

	require.NoError(t, db.Model(team).Update("key_id", "package-account").Error)
	require.NoError(t, db.Where("voice_id = ?", "before-package").Delete(&model.VoiceCloneOp{}).Error)
	placement, err := officialClonePlacement(7, model.OfficialCloneGroup)
	require.NoError(t, err)
	assert.Empty(t, placement, "ordinary/Fish operations never carry package placement")
	placement, err = officialClonePlacement(7, model.ElevenLabsCloneGroup)
	require.NoError(t, err)
	assert.Equal(t, "team-1", placement)
	for range 5 {
		require.NoError(t, db.Create(&model.VoiceCloneOp{
			UserId: 7, Group: model.OfficialCloneGroup, VoiceId: "ordinary-during-package", Kind: model.VoiceCloneOpCreate, CreatedAt: now,
		}).Error)
	}
	_, err = reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "team-1")
	require.NoError(t, err, "a package member needs no unrelated token entitlement and ordinary ops do not spend the package budget")
	require.NoError(t, db.Where("voice_id = ?", "ordinary-during-package").Delete(&model.VoiceCloneOp{}).Error)

	for range 5 {
		require.NoError(t, db.Create(&model.VoiceCloneOp{
			UserId: 7, Group: model.ElevenLabsCloneGroup, VoiceId: "in-package", Kind: model.VoiceCloneOpCreate, CreatedAt: now,
		}).Error)
	}
	_, err = reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpRestore, false, "team-1")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "最多新建或启用 5 次")

	require.NoError(t, db.Model(team).Updates(map[string]any{"clone_slots": 2, "max_ops": 30}).Error)
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 7, VoiceId: "package-one", Engine: model.VoiceEngineOfficial,
		Group: model.ElevenLabsCloneGroup, Status: model.VoiceStatusDone,
	}).Error)
	_, err = reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "team-1")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "套餐 11labs 克隆名额是 1 个")

	channel.Group = model.OfficialCloneGroup
	for range 4 {
		require.NoError(t, db.Create(&model.VoiceCloneOp{
			UserId: 7, Group: model.OfficialCloneGroup, VoiceId: "ordinary-op", Kind: model.VoiceCloneOpCreate, CreatedAt: now,
		}).Error)
	}
	_, err = reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "")
	require.NoError(t, err, "package operations do not consume the ordinary rolling budget")
	require.NoError(t, db.Create(&model.VoiceCloneOp{
		UserId: 7, Group: model.OfficialCloneGroup, VoiceId: "ordinary-op", Kind: model.VoiceCloneOpCreate, CreatedAt: now,
	}).Error)
	_, err = reserveOfficialCloneSlot(context.Background(), channel, 7, model.VoiceCloneOpCreate, false, "")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "最多新建或启用 5 次", "the ordinary route keeps the rolling five-op budget")
}

func TestUpsertAndRevokeUserVoiceEntitlement(t *testing.T) {
	db := setupVoiceCatalogDB(t)
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.Token{}, &model.UserVoiceEntitlement{}))
	require.NoError(t, db.Create(&model.User{
		Id: 7, Username: "grant-user", AffCode: "grant-aff",
	}).Error)

	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Params = gin.Params{{Key: "id", Value: "7"}}
	c.Request = httptest.NewRequest(http.MethodPost, "/api/user/7/voice-entitlement",
		strings.NewReader(`{"quota_limit":1000,"clone_slot_limit":2,"expires_at":0}`))
	UpsertUserVoiceEntitlement(c)
	require.Equal(t, http.StatusOK, recorder.Code)

	var response struct {
		Data voiceEntitlementView `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.NotEmpty(t, response.Data.TokenKey)
	assert.Equal(t, 1000, response.Data.QuotaLimit)
	assert.Equal(t, 2, response.Data.CloneSlotLimit)

	var token model.Token
	require.NoError(t, db.First(&token, response.Data.TokenId).Error)
	assert.Equal(t, model.ElevenLabsCloneGroup, token.Group)
	assert.Equal(t, 1000, token.RemainQuota)

	recorder = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(recorder)
	c.Params = gin.Params{{Key: "id", Value: "7"}}
	c.Request = httptest.NewRequest(http.MethodDelete, "/api/user/7/voice-entitlement", nil)
	DeleteUserVoiceEntitlement(c)
	require.Equal(t, http.StatusOK, recorder.Code)

	require.NoError(t, db.First(&token, response.Data.TokenId).Error)
	assert.Equal(t, common.TokenStatusDisabled, token.Status)
	entitlement, err := model.GetVoiceEntitlementByUser(7)
	require.NoError(t, err)
	assert.Nil(t, entitlement)
}

func TestRevokeVoiceEntitlementAfterTokenDeletion(t *testing.T) {
	db := setupVoiceCatalogDB(t)
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.Token{}, &model.UserVoiceEntitlement{}))
	require.NoError(t, db.Create(&model.User{Id: 7, Username: "grant-user", AffCode: "grant-aff"}).Error)
	require.NoError(t, db.Create(&model.UserVoiceEntitlement{
		UserId: 7, TokenId: 999, QuotaLimit: 1000, CloneSlotLimit: 1, Enabled: true,
	}).Error)

	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Params = gin.Params{{Key: "id", Value: "7"}}
	c.Request = httptest.NewRequest(http.MethodDelete, "/api/user/7/voice-entitlement", nil)
	DeleteUserVoiceEntitlement(c)
	require.Equal(t, http.StatusOK, recorder.Code)

	entitlement, err := model.GetVoiceEntitlementByUser(7)
	require.NoError(t, err)
	assert.Nil(t, entitlement)
}
