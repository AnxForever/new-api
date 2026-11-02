package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestChannelInfoScanAcceptsStringAndBytes(t *testing.T) {
	payload := `{"is_multi_key":true,"multi_key_size":2,"multi_key_mode":"polling"}`

	for _, value := range []interface{}{payload, []byte(payload)} {
		var info ChannelInfo
		require.NoError(t, info.Scan(value), "value type %T", value)
		assert.True(t, info.IsMultiKey)
		assert.Equal(t, 2, info.MultiKeySize)
	}

	var empty ChannelInfo
	require.NoError(t, empty.Scan(nil))
	assert.False(t, empty.IsMultiKey)
	require.NoError(t, empty.Scan(""))
	require.NoError(t, empty.Scan([]byte{}))
}
