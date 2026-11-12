package helper

import (
	"testing"

	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/stretchr/testify/require"
)

func TestApplyGroupBillingAlias(t *testing.T) {
	cfg := config.GlobalConfig.Get("group_billing_alias")
	require.NotNil(t, cfg)
	require.NoError(t, config.UpdateConfigFromMap(cfg, map[string]string{
		"aliases": `{"Gemini按量":{"m":"m-token"}}`,
	}))
	t.Cleanup(func() {
		require.NoError(t, config.UpdateConfigFromMap(cfg, map[string]string{"aliases": `{}`}))
	})

	info := &relaycommon.RelayInfo{UsingGroup: "Gemini按量", OriginModelName: "m"}
	require.Equal(t, "m-token", applyGroupBillingAlias(info))
	require.Equal(t, "m-token", info.BillingModelName)

	other := &relaycommon.RelayInfo{UsingGroup: "default", OriginModelName: "m"}
	require.Equal(t, "m", applyGroupBillingAlias(other))
	require.Empty(t, other.BillingModelName)
}
