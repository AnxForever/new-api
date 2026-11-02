package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
)

func useGroupRepairDB(t *testing.T) {
	t.Helper()
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&Ability{}))

	previousRatio := ratio_setting.GroupRatio2JSONString()
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1}`))
	t.Cleanup(func() {
		require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(previousRatio))
	})

	setting := operation_setting.GetGeneralSetting()
	previousDefault := setting.DefaultUserGroup
	t.Cleanup(func() {
		setting.DefaultUserGroup = previousDefault
	})
}

func TestBeforeCreateRejectsUnusableConfiguredGroup(t *testing.T) {
	useGroupRepairDB(t)
	operation_setting.GetGeneralSetting().DefaultUserGroup = "语音"

	user := &User{Username: "fallback-user", AffCode: "fallback-code", Quota: 1, AuthVersion: 1}
	require.NoError(t, DB.Create(user).Error)

	require.NoError(t, DB.First(user, user.Id).Error)
	assert.Equal(t, "default", user.Group, "默认分组不在倍率表里时必须回退到可用分组")
}

func TestRepairInvalidUserGroupsMovesOnlyUnroutableGroups(t *testing.T) {
	useGroupRepairDB(t)
	require.NoError(t, DB.Create(&Ability{Group: "旧分组", Model: "eleven-v4", ChannelId: 1, Enabled: true}).Error)

	stranded := &User{Username: "stranded", AffCode: "stranded-code", Group: "语音", Quota: 1, AuthVersion: 1}
	routable := &User{Username: "routable", AffCode: "routable-code", Group: "旧分组", Quota: 1, AuthVersion: 1}
	healthy := &User{Username: "healthy", AffCode: "healthy-code", Group: "default", Quota: 1, AuthVersion: 1}
	require.NoError(t, DB.Create(stranded).Error)
	require.NoError(t, DB.Create(routable).Error)
	require.NoError(t, DB.Create(healthy).Error)

	moved, err := RepairInvalidUserGroups()
	require.NoError(t, err)
	assert.EqualValues(t, 1, moved)

	require.NoError(t, DB.First(stranded, stranded.Id).Error)
	assert.Equal(t, "default", stranded.Group)
	require.NoError(t, DB.First(routable, routable.Id).Error)
	assert.Equal(t, "旧分组", routable.Group, "仍有启用渠道的分组不应被迁移")
	require.NoError(t, DB.First(healthy, healthy.Id).Error)
	assert.Equal(t, "default", healthy.Group)

	moved, err = RepairInvalidUserGroups()
	require.NoError(t, err)
	assert.Zero(t, moved, "重复执行应为幂等")
}
