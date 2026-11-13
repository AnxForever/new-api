package assistant

import (
	"context"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The memory fallback is what runs in single-node deployments without Redis.
// These cases must never depend on a live Redis instance.
func TestAcquireSupportActionStopsAtLimitWithoutRedis(t *testing.T) {
	previousRedis := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() { common.RedisEnabled = previousRedis })

	userID := 900001
	for i := 0; i < 2; i++ {
		allowed, err := AcquireSupportAction(context.Background(), userID, "ticket-test", 2)
		require.NoError(t, err)
		assert.True(t, allowed, "request %d must be allowed", i+1)
	}
	allowed, err := AcquireSupportAction(context.Background(), userID, "ticket-test", 2)
	require.NoError(t, err)
	assert.False(t, allowed, "the third request must be rejected")

	// Another scope has its own budget.
	allowed, err = AcquireSupportAction(context.Background(), userID, "feedback-test", 1)
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = AcquireSupportAction(context.Background(), 0, "ticket-test", 5)
	require.NoError(t, err)
	assert.False(t, allowed, "an anonymous/zero user never consumes a budget")
}

func TestSupportCooldownRoundTripWithoutRedis(t *testing.T) {
	previousRedis := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() { common.RedisEnabled = previousRedis })

	userID := 900002
	_, active := SupportCooldownRemaining(context.Background(), userID)
	assert.False(t, active)

	until := SetSupportCooldown(context.Background(), userID, 10)
	require.False(t, until.IsZero())
	assert.WithinDuration(t, time.Now().Add(10*time.Minute), until, 5*time.Second)

	remaining, active := SupportCooldownRemaining(context.Background(), userID)
	require.True(t, active)
	assert.Greater(t, remaining, 9*time.Minute)
	assert.LessOrEqual(t, remaining, 10*time.Minute)

	assert.True(t, SetSupportCooldown(context.Background(), userID, 0).IsZero())
	_, active = SupportCooldownRemaining(context.Background(), 0)
	assert.False(t, active, "user 0 is never in cooldown")
}

func TestPeekDailyDoesNotConsumeBudget(t *testing.T) {
	previousRedis := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() { common.RedisEnabled = previousRedis })

	userID := 900003
	before := PeekDaily(context.Background(), userID, 2)
	assert.True(t, before.Allowed)
	assert.Equal(t, 2, before.Limit-before.Used)
	again := PeekDaily(context.Background(), userID, 2)
	assert.Equal(t, before, again, "peeking must not change the counter")

	usage, err := AcquireDaily(context.Background(), userID, 2)
	require.NoError(t, err)
	require.True(t, usage.Allowed)
	after := PeekDaily(context.Background(), userID, 2)
	assert.Equal(t, 1, after.Limit-after.Used)
	assert.Equal(t, after.ResetAt.Unix(), usage.ResetAt.Unix())
}

// The site ships without a daily cap: limit 0 must allow every turn, create no
// counter, and leave ReleaseDaily with nothing to refund.
func TestAcquireDailyWithoutLimitNeverBlocks(t *testing.T) {
	previousRedis := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() { common.RedisEnabled = previousRedis })

	userID := 900004
	for i := 0; i < 5; i++ {
		usage, err := AcquireDaily(context.Background(), userID, 0)
		require.NoError(t, err)
		assert.True(t, usage.Allowed, "unlimited turn %d must be allowed", i+1)
		assert.Equal(t, 0, usage.Limit)
		assert.Empty(t, usage.key, "no counter is created without a limit")
		ReleaseDaily(context.Background(), userID, usage)
	}

	peek := PeekDaily(context.Background(), userID, 0)
	assert.True(t, peek.Allowed)
	assert.Equal(t, 0, peek.Limit)
	assert.Equal(t, 0, peek.Used)

	// A later explicit limit starts counting from zero.
	limited, err := AcquireDaily(context.Background(), userID, 1)
	require.NoError(t, err)
	require.True(t, limited.Allowed)
	assert.Equal(t, 1, limited.Used)
}
