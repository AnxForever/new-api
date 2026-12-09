package service

import (
	"testing"

	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A private own group (会员 today) carries a discount but no channels, so it
// must not appear among the groups a user can pick — neither in the key
// dropdown nor in the model plaza's group filter.
func TestSelectableGroupsHidesPrivateOwnGroup(t *testing.T) {
	savedUsable := setting.UserUsableGroups2JSONString()
	savedRatios := ratio_setting.GroupRatio2JSONString()
	t.Cleanup(func() {
		require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(savedUsable))
		require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(savedRatios))
	})

	require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(
		`{"语音-官方":"官方通道","语音-第三方":"清仓免费","生图":"按次计费"}`))
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(
		`{"语音-官方":0.36,"语音-第三方":0,"会员":1,"生图":1}`))

	member := SelectableGroups("会员")
	assert.NotContains(t, member, "会员")
	assert.Contains(t, member, "语音-官方")
	assert.NotContains(t, member, "语音-第三方")
	assert.Contains(t, member, "生图")

	official := SelectableGroups("语音-官方")
	assert.Contains(t, official, "语音-官方", "a publicly usable own group stays selectable")

	anonymous := SelectableGroups("")
	assert.Len(t, anonymous, 2, "anonymous visitors see exactly the public service groups")

	retired := GetUserUsableGroups("语音-第三方")
	assert.Contains(t, retired, "语音-官方")
	assert.NotContains(t, retired, "语音-第三方")
	assert.False(t, IsUserSelectableGroup("语音-第三方", "语音-第三方"))
}
