package controller

import (
	"testing"

	"github.com/QuantumNous/new-api/common"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// /api/model_health 对所有访客开放。上游分组名（gemini / claude / ...）暴露的是
// 供应商的渠道结构，公开页只能出现管理员自己配的展示别名——这正是它与
// AdminAuth 的 /api/upstream_health 分成两条链路的原因。任何人往公开视图里加回
// 上游标识都应该让这个测试红掉。
func TestPublicModelHealthGroupCarriesAliasOnly(t *testing.T) {
	payload, err := common.Marshal(publicModelHealthGroup{
		Name:     "酒馆-claude",
		Window:   "24h",
		SyncedAt: 1787231526,
	})
	require.NoError(t, err)

	var decoded map[string]any
	require.NoError(t, common.Unmarshal(payload, &decoded))

	assert.Equal(t, "酒馆-claude", decoded["name"])
	for _, leaked := range []string{"group", "alias", "base_url", "username", "last_error"} {
		assert.NotContains(t, decoded, leaked, "public model health must not expose %q", leaked)
	}
}
