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

// AcquireDaily consumes one message from the user's natural-day budget. A
// non-positive limit means the site does not cap questions, so no counter is
// created and the turn is always allowed.
func AcquireDaily(ctx context.Context, userID, limit int) (DailyUsage, error) {
	now := time.Now()
	resetAt := nextLocalMidnight(now)
	if limit <= 0 {
		return DailyUsage{Allowed: true, Limit: 0, ResetAt: resetAt}, nil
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

// PeekDaily reports the user's used budget without consuming any of it. The
// cooldown reply must show the same quota shape as a normal turn while staying
// outside the model budget, so it cannot call AcquireDaily.
func PeekDaily(ctx context.Context, userID, limit int) DailyUsage {
	now := time.Now()
	resetAt := nextLocalMidnight(now)
	if userID <= 0 {
		return DailyUsage{Allowed: false, Limit: limit, ResetAt: resetAt}
	}
	if limit <= 0 {
		// Unlimited: there is no counter to peek at, and the caller must not
		// render a quota.
		return DailyUsage{Allowed: true, Limit: 0, ResetAt: resetAt}
	}
	day := now.Format("2006-01-02")
	used := 0
	if common.RedisEnabled && common.RDB != nil {
		// A missing key means no turn has been used today yet.
		if value, err := common.RDB.Get(ctx, fmt.Sprintf("assistant:user:%d:%s", userID, day)).Int(); err == nil && value > 0 {
			used = value
		}
	} else {
		memoryCountersMu.Lock()
		if counter, ok := memoryCounters[userID]; ok && counter.day == day {
			used = counter.count
		}
		memoryCountersMu.Unlock()
	}
	if used > limit {
		used = limit
	}
	return DailyUsage{Allowed: used < limit, Used: used, Limit: limit, ResetAt: resetAt, day: day}
}

// ReleaseDaily returns one message to the budget when the request failed before
// the user received any model output.
func ReleaseDaily(ctx context.Context, userID int, usage DailyUsage) {
	// An unlimited turn never reserved a counter, so there is nothing to give
	// back.
	if !usage.Allowed || usage.key == "" {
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

var (
	supportCounters   = map[string]*memoryCounter{}
	supportCountersMu sync.Mutex
	supportCooldowns  = map[int]time.Time{}
	supportCooldownMu sync.Mutex
)

// AcquireSupportAction applies a per-user daily budget to support actions
// (feedback, tickets). It reuses the daily counter script but keeps its own
// key namespace so it never consumes chat quota.
func AcquireSupportAction(ctx context.Context, userID int, scope string, limit int) (bool, error) {
	if userID <= 0 || limit <= 0 {
		return false, nil
	}
	now := time.Now()
	day := now.Format("2006-01-02")
	key := fmt.Sprintf("assistant:support:%s:%d:%s", scope, userID, day)
	resetAt := nextLocalMidnight(now)
	if common.RedisEnabled && common.RDB != nil {
		value, err := common.RDB.Eval(ctx, dailyIncrScript, []string{key}, limit, resetAt.Unix()).Int()
		if err != nil {
			return false, err
		}
		return value >= 0, nil
	}

	supportCountersMu.Lock()
	defer supportCountersMu.Unlock()
	// Keys include the day, so drop yesterday's rows once the map grows.
	if len(supportCounters) > 4096 {
		for key, counter := range supportCounters {
			if counter.day != day {
				delete(supportCounters, key)
			}
		}
	}
	counter, ok := supportCounters[key]
	if !ok || counter.day != day {
		counter = &memoryCounter{day: day}
		supportCounters[key] = counter
	}
	if counter.count >= limit {
		return false, nil
	}
	counter.count++
	return true, nil
}

// SetSupportCooldown starts (or restarts) the period during which the assistant
// answers with a fixed "transferred to a human" message instead of calling the
// model. It never blocks the user from submitting more ticket details.
func SetSupportCooldown(ctx context.Context, userID int, minutes int) time.Time {
	if userID <= 0 || minutes <= 0 {
		return time.Time{}
	}
	until := time.Now().Add(time.Duration(minutes) * time.Minute)
	if common.RedisEnabled && common.RDB != nil {
		common.RDB.Set(ctx, supportCooldownKey(userID), "1", time.Until(until))
		return until
	}
	supportCooldownMu.Lock()
	supportCooldowns[userID] = until
	supportCooldownMu.Unlock()
	return until
}

// SupportCooldownRemaining reports whether the user is still in cooldown and
// how long is left.
func SupportCooldownRemaining(ctx context.Context, userID int) (time.Duration, bool) {
	if userID <= 0 {
		return 0, false
	}
	if common.RedisEnabled && common.RDB != nil {
		ttl, err := common.RDB.TTL(ctx, supportCooldownKey(userID)).Result()
		if err != nil || ttl <= 0 {
			return 0, false
		}
		return ttl, true
	}
	now := time.Now()
	supportCooldownMu.Lock()
	defer supportCooldownMu.Unlock()
	until, ok := supportCooldowns[userID]
	if !ok {
		return 0, false
	}
	if !now.Before(until) {
		delete(supportCooldowns, userID)
		return 0, false
	}
	return until.Sub(now), true
}

func supportCooldownKey(userID int) string {
	return fmt.Sprintf("assistant:support:cooldown:%d", userID)
}
