package model

import (
	"errors"
	"sync"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func useCheckinRewardDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&Checkin{}))
	require.NoError(t, db.Where("1 = 1").Delete(&Checkin{}).Error)
	setting := operation_setting.GetCheckinSetting()
	oldSetting := *setting
	oldBatch := common.BatchUpdateEnabled
	*setting = operation_setting.CheckinSetting{Enabled: true, MinQuota: 2500, MaxQuota: 2500}
	// Reward credits must remain synchronous database writes even when normal
	// usage accounting is batched.
	common.BatchUpdateEnabled = true
	t.Cleanup(func() {
		*setting = oldSetting
		common.BatchUpdateEnabled = oldBatch
	})
	return db
}

func seedCheckinRewardUser(t *testing.T, db *gorm.DB, quota int) *User {
	t.Helper()
	user := &User{Username: "checkin-user", AffCode: "checkin-code", Quota: quota, AuthVersion: 1}
	require.NoError(t, db.Create(user).Error)
	return user
}

func assertCheckinRewardCount(t *testing.T, db *gorm.DB, userId int, want int64) {
	t.Helper()
	var count int64
	require.NoError(t, db.Model(&Checkin{}).Where("user_id = ?", userId).Count(&count).Error)
	assert.Equal(t, want, count)
}

func TestCheckinRewardsCreditExactlyOnceAndSyncCache(t *testing.T) {
	db := useCheckinRewardDB(t)
	useUserCacheMiniRedis(t)
	user := seedCheckinRewardUser(t, db, 100)
	require.NoError(t, populateUserCache(*user))

	checkin, err := UserCheckin(user.Id)
	require.NoError(t, err)
	assert.Equal(t, 2500, checkin.QuotaAwarded)
	assert.Equal(t, user.Id, checkin.UserId)
	assert.Equal(t, 2600, readRewardUser(t, db, user.Id).Quota)
	cached, err := cacheGetUserBase(user.Id)
	require.NoError(t, err)
	assert.Equal(t, 2600, cached.Quota, "committed credit must be usable before the request returns")

	repeated, err := UserCheckin(user.Id)
	require.Error(t, err)
	assert.Nil(t, repeated)
	assertCheckinRewardCount(t, db, user.Id, 1)
	assert.Equal(t, 2600, readRewardUser(t, db, user.Id).Quota)
	cached, err = cacheGetUserBase(user.Id)
	require.NoError(t, err)
	assert.Equal(t, 2600, cached.Quota)
}

func TestCheckinRewardsConcurrentRequestsCreditOnce(t *testing.T) {
	db := useCheckinRewardDB(t)
	user := seedCheckinRewardUser(t, db, 100)
	const attempts = 12
	start := make(chan struct{})
	results := make(chan error, attempts)
	var wg sync.WaitGroup
	for range attempts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, err := UserCheckin(user.Id)
			results <- err
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	winners := 0
	for err := range results {
		if err == nil {
			winners++
		}
	}
	require.Equal(t, 1, winners)
	assertCheckinRewardCount(t, db, user.Id, 1)
	assert.Equal(t, 2600, readRewardUser(t, db, user.Id).Quota)
}

func TestCheckinRewardsEnforceWalletCeilingAndPermitRetry(t *testing.T) {
	for _, overflow := range []bool{false, true} {
		name := "exact-ceiling"
		if overflow {
			name = "overflow"
		}
		t.Run(name, func(t *testing.T) {
			db := useCheckinRewardDB(t)
			useUserCacheMiniRedis(t)
			initial := common.MaxWalletQuota - 2500
			if overflow {
				initial++
			}
			user := seedCheckinRewardUser(t, db, initial)
			require.NoError(t, populateUserCache(*user))
			checkin, err := UserCheckin(user.Id)
			if !overflow {
				require.NoError(t, err)
				assert.Equal(t, 2500, checkin.QuotaAwarded)
				assert.Equal(t, common.MaxWalletQuota, readRewardUser(t, db, user.Id).Quota)
				assertCheckinRewardCount(t, db, user.Id, 1)
				return
			}

			require.ErrorIs(t, err, ErrTopUpQuotaLimitExceeded)
			assert.Nil(t, checkin)
			assertCheckinRewardCount(t, db, user.Id, 0)
			assert.Equal(t, initial, readRewardUser(t, db, user.Id).Quota)
			cached, err := cacheGetUserBase(user.Id)
			require.NoError(t, err)
			assert.Equal(t, initial, cached.Quota, "rolled-back credits must not change the cache")

			// Freeing wallet capacity permits the same day's check-in because the
			// rejected credit did not leave a consumed daily record.
			require.NoError(t, db.Model(user).Update("quota", 100).Error)
			user.Quota = 100
			require.NoError(t, populateUserCache(*user))
			_, err = UserCheckin(user.Id)
			require.NoError(t, err)
			assertCheckinRewardCount(t, db, user.Id, 1)
			assert.Equal(t, 2600, readRewardUser(t, db, user.Id).Quota)
		})
	}
}

func TestCheckinRewardsMissingUsersDoNotConsumeCheckin(t *testing.T) {
	for _, state := range []string{"missing", "deleted"} {
		t.Run(state, func(t *testing.T) {
			db := useCheckinRewardDB(t)
			userId := 987654
			if state == "deleted" {
				user := seedCheckinRewardUser(t, db, 100)
				userId = user.Id
				require.NoError(t, db.Delete(user).Error)
			}
			checkin, err := UserCheckin(userId)
			require.ErrorIs(t, err, gorm.ErrRecordNotFound)
			assert.Nil(t, checkin)
			assertCheckinRewardCount(t, db, userId, 0)
		})
	}
}

func TestCheckinRewardsDatabaseFailureRollsBackAndAllowsRetry(t *testing.T) {
	db := useCheckinRewardDB(t)
	useUserCacheMiniRedis(t)
	user := seedCheckinRewardUser(t, db, 100)
	require.NoError(t, populateUserCache(*user))
	creditFailure := errors.New("checkin credit write failed")
	const callback = "test:fail_checkin_credit"
	require.NoError(t, db.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "users" {
			tx.AddError(creditFailure)
		}
	}))
	registered := true
	t.Cleanup(func() {
		if registered {
			_ = db.Callback().Update().Remove(callback)
		}
	})

	checkin, err := UserCheckin(user.Id)
	require.ErrorIs(t, err, creditFailure)
	assert.Nil(t, checkin)
	assertCheckinRewardCount(t, db, user.Id, 0)
	assert.Equal(t, 100, readRewardUser(t, db, user.Id).Quota)
	cached, err := cacheGetUserBase(user.Id)
	require.NoError(t, err)
	assert.Equal(t, 100, cached.Quota)

	require.NoError(t, db.Callback().Update().Remove(callback))
	registered = false
	_, err = UserCheckin(user.Id)
	require.NoError(t, err)
	assertCheckinRewardCount(t, db, user.Id, 1)
	assert.Equal(t, 2600, readRewardUser(t, db, user.Id).Quota)
	cached, err = cacheGetUserBase(user.Id)
	require.NoError(t, err)
	assert.Equal(t, 2600, cached.Quota)
}

func TestCheckinRewardsRejectInvalidEnabledRanges(t *testing.T) {
	cases := []struct {
		name string
		min  int
		max  int
	}{
		{"negative", -1, 2500},
		{"zero", 0, 2500},
		{"reversed", 2500, 2499},
		{"exclusive ceiling", 2500, common.MaxQuota},
		{"integer overflow", 1, int(^uint(0) >> 1)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := useCheckinRewardDB(t)
			user := seedCheckinRewardUser(t, db, 100)
			setting := operation_setting.GetCheckinSetting()
			setting.MinQuota, setting.MaxQuota = tc.min, tc.max
			checkin, err := UserCheckin(user.Id)
			require.Error(t, err)
			assert.Nil(t, checkin)
			assertCheckinRewardCount(t, db, user.Id, 0)
			assert.Equal(t, 100, readRewardUser(t, db, user.Id).Quota)
		})
	}
}

func TestCheckinRewardsAcceptLargestSafeRange(t *testing.T) {
	db := useCheckinRewardDB(t)
	user := seedCheckinRewardUser(t, db, 0)
	setting := operation_setting.GetCheckinSetting()
	setting.MinQuota = 1
	setting.MaxQuota = common.MaxQuota - 1
	checkin, err := UserCheckin(user.Id)
	require.NoError(t, err)
	assert.GreaterOrEqual(t, checkin.QuotaAwarded, 1)
	assert.Less(t, checkin.QuotaAwarded, common.MaxQuota)
	assert.Equal(t, checkin.QuotaAwarded, readRewardUser(t, db, user.Id).Quota)
	assertCheckinRewardCount(t, db, user.Id, 1)
}

func TestCheckinRewardsDisabledDoNotCredit(t *testing.T) {
	db := useCheckinRewardDB(t)
	user := seedCheckinRewardUser(t, db, 100)
	operation_setting.GetCheckinSetting().Enabled = false
	checkin, err := UserCheckin(user.Id)
	require.Error(t, err)
	assert.Nil(t, checkin)
	assertCheckinRewardCount(t, db, user.Id, 0)
	assert.Equal(t, 100, readRewardUser(t, db, user.Id).Quota)
}
