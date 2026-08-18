package service

import (
	"testing"

	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// configureAdminAssignedGroupTest 复现「分组完全由管理员指派」的配置：
// UserUsableGroups 清空，于是用户无法自行切换到别的分组；每个用户能用什么，
// 只取决于管理员在用户编辑页给他选的那个分组。分组本身必须存在于 GroupRatio，
// 否则不会出现在管理端的分组下拉框里（见 controller.GetGroups）。
func configureAdminAssignedGroupTest(t *testing.T) {
	t.Helper()
	originalUsable := setting.UserUsableGroups2JSONString()
	originalRatios := ratio_setting.GroupRatio2JSONString()

	require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(`{}`))
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(
		`{"all":1,"claude":1,"gpt":1,"glm":1,"stepfun":1}`))

	t.Cleanup(func() {
		require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(originalUsable))
		require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(originalRatios))
	})
}

// 核心契约：清空全局可用分组后，用户只剩下管理员指派给他的那一个分组。
func TestAdminAssignedGroupIsTheOnlySelectableOne(t *testing.T) {
	configureAdminAssignedGroupTest(t)

	cases := []struct {
		assigned string
		denied   []string
	}{
		{assigned: "claude", denied: []string{"gpt", "glm", "stepfun", "all"}},
		{assigned: "stepfun", denied: []string{"claude", "gpt", "glm", "all"}},
		{assigned: "all", denied: []string{}},
	}

	for _, tc := range cases {
		t.Run("被指派为_"+tc.assigned, func(t *testing.T) {
			assert.True(t, IsUserSelectableGroup(tc.assigned, tc.assigned),
				"用户应当可以使用管理员指派的分组 %s", tc.assigned)
			for _, g := range tc.denied {
				assert.False(t, IsUserSelectableGroup(tc.assigned, g),
					"被指派 %s 的用户不应当能切换到 %s", tc.assigned, g)
			}
		})
	}
}

// 管理端分组下拉框的数据源是 GroupRatio，未登记的分组选不到，
// 因此「可指派的分组」与「已配置倍率的分组」必须是同一批。
func TestGroupWithoutRatioIsNotAssignable(t *testing.T) {
	configureAdminAssignedGroupTest(t)

	assert.False(t, ratio_setting.ContainsGroupRatio("u_someone"),
		"未登记倍率的分组不会出现在管理端下拉框中")
	assert.False(t, IsUserSelectableGroup("u_someone", "u_someone"),
		"未登记倍率的分组即便被写进用户记录也不可用")

	assert.True(t, ratio_setting.ContainsGroupRatio("claude"))
	assert.True(t, IsUserSelectableGroup("claude", "claude"))
}

// 需要「某用户能用两个分组」时，用 GroupSpecialUsableGroup 按分组追加，
// 而不必给该用户单独造一个分组。
func TestExtraGroupCanBeGrantedOnTopOfAssignedGroup(t *testing.T) {
	configureAdminAssignedGroupTest(t)

	special := ratio_setting.GetGroupRatioSetting().GroupSpecialUsableGroup
	originalSpecial := special.ReadAll()
	special.Set("stepfun", map[string]string{"+:glm": "GLM"})
	t.Cleanup(func() {
		special.Clear()
		special.AddAll(originalSpecial)
	})

	assert.True(t, IsUserSelectableGroup("stepfun", "stepfun"), "本身的分组仍可用")
	assert.True(t, IsUserSelectableGroup("stepfun", "glm"), "追加的分组变为可用")
	assert.False(t, IsUserSelectableGroup("stepfun", "claude"), "未追加的分组仍不可用")
	assert.False(t, IsUserSelectableGroup("claude", "glm"), "其他分组的用户不受影响")
}
