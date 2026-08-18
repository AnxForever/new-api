package service

import (
	"testing"

	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// configureGrantedGroupTest 复现「逐个用户勾选可用分组」的配置：全局
// UserUsableGroups 留一个基础分组，其余权限由管理员在用户管理里逐人勾选，
// 结果存进 User.UsableGroups 并作为 grantedGroups 传入鉴权。
func configureGrantedGroupTest(t *testing.T) {
	t.Helper()
	originalUsable := setting.UserUsableGroups2JSONString()
	originalRatios := ratio_setting.GroupRatio2JSONString()

	require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(`{"stepfun":"StepFun"}`))
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(
		`{"all":1,"claude":1,"gpt":1,"glm":1,"stepfun":1}`))

	t.Cleanup(func() {
		require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(originalUsable))
		require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(originalRatios))
	})
}

func TestParseUserUsableGroupsIgnoresBlankEntries(t *testing.T) {
	cases := []struct {
		raw  string
		want []string
	}{
		{"", []string{}},
		{"   ", []string{}},
		{"claude", []string{"claude"}},
		{"claude,glm", []string{"claude", "glm"}},
		{" claude , glm ", []string{"claude", "glm"}},
		{"claude,,glm,", []string{"claude", "glm"}},
	}
	for _, tc := range cases {
		assert.Equal(t, tc.want, ParseUserUsableGroups(tc.raw), "输入 %q", tc.raw)
	}
}

// 核心契约：管理员勾选了什么，用户就能用什么；没勾的一律用不了。
func TestGrantedGroupsDecideWhatAUserCanSelect(t *testing.T) {
	configureGrantedGroupTest(t)

	cases := []struct {
		name      string
		userGroup string
		granted   string
		allowed   []string
		denied    []string
	}{
		{
			name:      "只勾选了 claude",
			userGroup: "default",
			granted:   "claude",
			allowed:   []string{"claude", "stepfun"}, // stepfun 来自全局基础分组
			denied:    []string{"gpt", "glm", "all"},
		},
		{
			name:      "勾选了两个分组",
			userGroup: "default",
			granted:   "claude,glm",
			allowed:   []string{"claude", "glm", "stepfun"},
			denied:    []string{"gpt", "all"},
		},
		{
			name:      "没有任何额外授权",
			userGroup: "default",
			granted:   "",
			allowed:   []string{"stepfun"},
			denied:    []string{"claude", "gpt", "glm", "all"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, g := range tc.allowed {
				assert.True(t, IsUserSelectableGroup(tc.userGroup, tc.granted, g),
					"授权 %q 后应当可以使用 %s", tc.granted, g)
			}
			for _, g := range tc.denied {
				assert.False(t, IsUserSelectableGroup(tc.userGroup, tc.granted, g),
					"授权 %q 时不应当可以使用 %s", tc.granted, g)
			}
		})
	}
}

// 授权只对当前用户生效，改一个人不会波及其他人。
func TestGrantedGroupsAreScopedToTheIndividualUser(t *testing.T) {
	configureGrantedGroupTest(t)

	assert.True(t, IsUserSelectableGroup("default", "claude", "claude"),
		"被授权 claude 的用户可用")
	assert.False(t, IsUserSelectableGroup("default", "glm", "claude"),
		"只被授权 glm 的用户不能用 claude")
	assert.False(t, IsUserSelectableGroup("default", "", "claude"),
		"未被授权的用户不能用 claude")
}

// 授权一个没有配置倍率的分组不会凭空生效：管理端下拉框的数据源是 GroupRatio，
// 且 IsUserSelectableGroup 会再校验一次，避免脏数据放行。
func TestGrantingGroupWithoutRatioHasNoEffect(t *testing.T) {
	configureGrantedGroupTest(t)

	assert.False(t, ratio_setting.ContainsGroupRatio("ghost"))
	assert.False(t, IsUserSelectableGroup("default", "ghost", "ghost"),
		"未登记倍率的分组即便被授权也不可用")
	assert.True(t, IsUserSelectableGroup("default", "ghost,claude", "claude"),
		"同批次里合法的分组不受影响")
}

// 用户自身所属分组始终可用，不需要额外勾选。
func TestOwnGroupRemainsUsableWithoutExplicitGrant(t *testing.T) {
	configureGrantedGroupTest(t)

	assert.True(t, IsUserSelectableGroup("claude", "", "claude"),
		"用户自身分组无需授权即可使用")
	assert.Contains(t, GetUserUsableGroups("claude", ""), "claude")
}
