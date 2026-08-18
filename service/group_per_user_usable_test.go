package service

import (
	"testing"

	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// configurePerUserGroupTest 复现「白名单 + 逐用户授权」这套线上配置：
// 全局只开放一个基础分组，其余权限通过 GroupSpecialUsableGroup 按用户的
// 身份分组逐个追加。u_* 形式的身份分组刻意不写进 GroupRatio，这样它只是
// 一个标签，用户既选不到它、也不会误落到一个没有渠道的空分组上。
func configurePerUserGroupTest(t *testing.T) {
	t.Helper()
	originalUsable := setting.UserUsableGroups2JSONString()
	originalRatios := ratio_setting.GroupRatio2JSONString()
	originalSpecial := ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup.ReadAll()

	require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(`{"stepfun":"StepFun"}`))
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(
		`{"all":1,"claude":1,"gpt":1,"glm":1,"stepfun":1,"deepseek-amd":1}`))

	special := ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup
	special.AddAll(map[string]map[string]string{
		"u_nospring": {"+:stepfun": "StepFun", "+:glm": "GLM"},
		"all": {"+:claude": "Claude", "+:gpt": "GPT", "+:glm": "GLM",
			"+:stepfun": "StepFun", "+:deepseek-amd": "DeepSeek AMD"},
	})

	t.Cleanup(func() {
		require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(originalUsable))
		require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(originalRatios))
		s := ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup
		s.Clear()
		s.AddAll(originalSpecial)
	})
}

func TestPerUserUsableGroupsGrantsOnlyConfiguredGroups(t *testing.T) {
	configurePerUserGroupTest(t)

	cases := []struct {
		name      string
		userGroup string
		allowed   []string
		denied    []string
	}{
		{
			// 逐用户授权：只拿到 stepfun + glm，碰不到 claude/gpt/all
			name:      "被单独授权的用户",
			userGroup: "u_nospring",
			allowed:   []string{"stepfun", "glm"},
			denied:    []string{"claude", "gpt", "all", "deepseek-amd"},
		},
		{
			// 没有任何单独配置的新注册用户，只落在全局基础分组上
			name:      "新注册用户",
			userGroup: "default",
			allowed:   []string{"stepfun"},
			denied:    []string{"claude", "gpt", "glm", "all"},
		},
		{
			name:      "管理员身份",
			userGroup: "all",
			allowed:   []string{"all", "claude", "gpt", "glm", "stepfun", "deepseek-amd"},
			denied:    []string{},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, g := range tc.allowed {
				assert.True(t, IsUserSelectableGroup(tc.userGroup, g),
					"用户分组 %s 应当可以选择 %s", tc.userGroup, g)
			}
			for _, g := range tc.denied {
				assert.False(t, IsUserSelectableGroup(tc.userGroup, g),
					"用户分组 %s 不应当可以选择 %s", tc.userGroup, g)
			}
		})
	}
}

// 身份标签本身不可被选中：它不在 GroupRatio 里，即使 GetUserUsableGroups
// 会把用户自身分组强制塞进列表，也必须挡在 IsUserSelectableGroup 这一层。
func TestIdentityGroupItselfIsNotSelectable(t *testing.T) {
	configurePerUserGroupTest(t)

	assert.Contains(t, GetUserUsableGroups("u_nospring"), "u_nospring",
		"用户自身分组会被强制加入可见列表")
	assert.False(t, IsUserSelectableGroup("u_nospring", "u_nospring"),
		"但身份标签没有配置倍率，不应当可被选作计费分组")
}

// 改一个用户的授权不得影响其他用户——这是「逐用户自由配置」的核心前提。
func TestChangingOneUserGrantDoesNotAffectOthers(t *testing.T) {
	configurePerUserGroupTest(t)

	require.True(t, IsUserSelectableGroup("u_nospring", "glm"))
	require.False(t, IsUserSelectableGroup("default", "glm"))

	// 收回 u_nospring 的 glm 授权
	special := ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup
	special.Set("u_nospring", map[string]string{"+:stepfun": "StepFun"})

	assert.False(t, IsUserSelectableGroup("u_nospring", "glm"), "授权应已被收回")
	assert.True(t, IsUserSelectableGroup("u_nospring", "stepfun"), "其余授权不受影响")
	assert.True(t, IsUserSelectableGroup("all", "glm"), "其他身份的授权不受影响")
	assert.True(t, IsUserSelectableGroup("default", "stepfun"), "全局基础分组不受影响")
}
