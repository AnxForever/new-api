package assistant

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/google/uuid"
)

// dailyIncrScript atomically increments a per-day counter and rolls the
// increment back when the limit is exceeded. A plain INCR + EXPIRE is not
// enough because a concurrent request could see the key without a TTL.
var dailyIncrScript = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIREAT', KEYS[1], ARGV[2])
end
if current > tonumber(ARGV[1]) then
  redis.call('DECR', KEYS[1])
  return -1
end
return current
`

type DailyUsage struct {
	Allowed bool
	Used    int
	Limit   int
	ResetAt time.Time
	day     string
	key     string
}

type memoryCounter struct {
	day   string
	count int
}

type inflightEntry struct {
	expires time.Time
	owner   string
}

var (
	memoryCounters   = map[int]*memoryCounter{}
	memoryCountersMu sync.Mutex
	inflightUsers    = map[int]inflightEntry{}
	inflightMu       sync.Mutex
	globalInflight   int64
)

// AcquireDaily consumes one message from the user's natural-day budget.
func AcquireDaily(ctx context.Context, userID, limit int) (DailyUsage, error) {
	now := time.Now()
	resetAt := nextLocalMidnight(now)
	if limit <= 0 {
		return DailyUsage{Allowed: false, Limit: limit, ResetAt: resetAt}, nil
	}
	day := now.Format("2006-01-02")
	key := fmt.Sprintf("assistant:user:%d:%s", userID, day)

	if common.RedisEnabled && common.RDB != nil {
		value, err := common.RDB.Eval(ctx, dailyIncrScript, []string{key}, limit, resetAt.Unix()).Int()
		if err != nil {
			return DailyUsage{}, err
		}
		if value < 0 {
			return DailyUsage{Allowed: false, Used: limit, Limit: limit, ResetAt: resetAt}, nil
		}
		return DailyUsage{Allowed: true, Used: value, Limit: limit, ResetAt: resetAt, day: day, key: key}, nil
	}

	memoryCountersMu.Lock()
	defer memoryCountersMu.Unlock()
	counter, ok := memoryCounters[userID]
	if !ok || counter.day != day {
		counter = &memoryCounter{day: day}
		memoryCounters[userID] = counter
	}
	if counter.count >= limit {
		return DailyUsage{Allowed: false, Used: counter.count, Limit: limit, ResetAt: resetAt}, nil
	}
	counter.count++
	return DailyUsage{Allowed: true, Used: counter.count, Limit: limit, ResetAt: resetAt, day: day, key: key}, nil
}

// ReleaseDaily returns one message to the budget when the request failed before
// the user received any model output.
func ReleaseDaily(ctx context.Context, userID int, usage DailyUsage) {
	if !usage.Allowed {
		return
	}
	if common.RedisEnabled && common.RDB != nil {
		// Refund the day that was reserved even if this turn crossed midnight.
		// Missing/expired keys must never become immortal negative counters.
		common.RDB.Eval(ctx, `
if tonumber(redis.call('GET', KEYS[1]) or '0') > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0`, []string{usage.key})
		return
	}
	memoryCountersMu.Lock()
	defer memoryCountersMu.Unlock()
	if counter, ok := memoryCounters[userID]; ok && counter.day == usage.day && counter.count > 0 {
		counter.count--
	}
}

// AcquireInflight rejects a second concurrent turn for the same user. It
// returns a release func; callers must always invoke it.
func AcquireInflight(userID int, ttl time.Duration) (func(), bool) {
	key := fmt.Sprintf("assistant:inflight:%d", userID)
	owner := uuid.NewString()
	if common.RedisEnabled && common.RDB != nil {
		redisClient := common.RDB
		ok, err := redisClient.SetNX(context.Background(), key, owner, ttl).Result()
		if err != nil || !ok {
			return nil, false
		}
		return sync.OnceFunc(func() {
			redisClient.Eval(context.Background(), `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`, []string{key}, owner)
		}), true
	}

	now := time.Now()
	inflightMu.Lock()
	defer inflightMu.Unlock()
	for id, entry := range inflightUsers {
		if !now.Before(entry.expires) {
			delete(inflightUsers, id)
		}
	}
	if _, exists := inflightUsers[userID]; exists {
		return nil, false
	}
	inflightUsers[userID] = inflightEntry{expires: now.Add(ttl), owner: owner}
	return sync.OnceFunc(func() {
		inflightMu.Lock()
		if inflightUsers[userID].owner == owner {
			delete(inflightUsers, userID)
		}
		inflightMu.Unlock()
	}), true
}

// AcquireGlobal bounds total concurrent assistant turns in this process.
func AcquireGlobal(max int) (func(), bool) {
	if max <= 0 {
		max = 1
	}
	for {
		current := atomic.LoadInt64(&globalInflight)
		if current >= int64(max) {
			return nil, false
		}
		if atomic.CompareAndSwapInt64(&globalInflight, current, current+1) {
			return sync.OnceFunc(func() { atomic.AddInt64(&globalInflight, -1) }), true
		}
	}
}

func nextLocalMidnight(now time.Time) time.Time {
	year, month, day := now.Date()
	return time.Date(year, month, day+1, 0, 0, 0, 0, now.Location())
}
