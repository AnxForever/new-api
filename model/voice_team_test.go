package model

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	mysqldriver "github.com/go-sql-driver/mysql"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

const voiceTeamTestPlanId = 9101

// useVoiceTeamDB sets up a ¥69 package plan worth 9,000,000 quota and users
// with the given balances (user ids start at 1).
func useVoiceTeamDB(t *testing.T, balances ...int) {
	t.Helper()
	previousLogType := common.LogDatabaseType()
	t.Cleanup(func() { common.SetLogDatabaseType(previousLogType) })
	if os.Getenv("VOICE_TEAM_TEST_DSN") == "" {
		useOfficialCloneDB(t)
		common.SetLogDatabaseType(common.DatabaseTypeSQLite)
	} else {
		previousDB, previousLogDB := DB, LOG_DB
		previousMainType := common.MainDatabaseType()
		db, databaseType := openVoiceWalletTestDB(t, "VOICE_TEAM_TEST_DSN")
		DB, LOG_DB = db, db
		common.SetMainDatabaseType(databaseType)
		common.SetLogDatabaseType(databaseType)
		if os.Getenv("VOICE_TEAM_TEST_LOG_DSN") != "" {
			logDB, logType := openVoiceWalletTestDB(t, "VOICE_TEAM_TEST_LOG_DSN")
			LOG_DB = logDB
			common.SetLogDatabaseType(logType)
		}
		t.Cleanup(func() {
			DB, LOG_DB = previousDB, previousLogDB
			common.SetMainDatabaseType(previousMainType)
		})
		require.NoError(t, DB.AutoMigrate(&User{}, &UserVoice{}, &VoiceCloneOp{}))
		require.NoError(t, LOG_DB.AutoMigrate(&Log{}))
		for _, table := range []any{&User{}, &UserVoice{}, &VoiceCloneOp{}} {
			require.NoError(t, DB.Unscoped().Where("1 = 1").Delete(table).Error)
		}
		require.NoError(t, LOG_DB.Where("1 = 1").Delete(&Log{}).Error)
	}
	require.NoError(t, DB.AutoMigrate(&SubscriptionPlan{}, &UserSubscription{}, &SubscriptionPreConsumeRecord{}, &VoiceTeam{}, &VoiceTeamMember{}, &VoiceTeamCharUsage{}, &VoicePackageSpeechRequest{}, &VoicePackageKey{}, &SystemTask{}, &VoiceWalletEvent{}))
	for _, table := range []any{&SubscriptionPreConsumeRecord{}, &SubscriptionPlan{}, &UserSubscription{}, &VoiceTeam{}, &VoiceTeamMember{}, &VoiceTeamCharUsage{}, &VoicePackageSpeechRequest{}, &VoicePackageKey{}, &VoiceWalletEvent{}} {
		require.NoError(t, DB.Where("1 = 1").Delete(table).Error)
	}
	require.NoError(t, DB.Create(&SubscriptionPlan{
		Id: voiceTeamTestPlanId, Title: "语音套餐", PriceAmount: 69, Currency: "CNY",
		DurationUnit: "month", DurationValue: 1, Enabled: true, TotalAmount: 9_000_000,
	}).Error)
	InvalidateSubscriptionPlanCache(voiceTeamTestPlanId)

	setting := operation_setting.GetVoicePackageSetting()
	previous := *setting
	previousUnit := common.QuotaPerUnit
	setting.PlanId = voiceTeamTestPlanId
	setting.CloneSlots = 30
	setting.Chars = 120_000
	setting.MaxOps = 30
	setting.FormHours = 24
	common.QuotaPerUnit = 500000
	previousBatch := common.BatchUpdateEnabled
	common.BatchUpdateEnabled = false
	previousRedis := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() {
		common.BatchUpdateEnabled = previousBatch
		common.RedisEnabled = previousRedis
		*setting = previous
		common.QuotaPerUnit = previousUnit
		InvalidateSubscriptionPlanCache(voiceTeamTestPlanId)
	})

	for i, balance := range balances {
		id := i + 1
		require.NoError(t, DB.Create(&User{
			Id: id, Username: fmt.Sprintf("vt%d", id), Password: "unused-test",
			AffCode: fmt.Sprintf("VT%d", id), Quota: balance, CreatedAt: common.GetTimestamp(),
		}).Error)
	}
}

// openVoiceWalletTestDB only accepts deliberately provisioned local test
// databases. It never reads application SQL_DSN or LOG_SQL_DSN credentials.
func openVoiceWalletTestDB(t *testing.T, envName string) (*gorm.DB, common.DatabaseType) {
	t.Helper()
	require.Equal(t, "1", os.Getenv("VOICE_TEAM_TEST_ALLOW_RESET"), "cross-database fixtures require explicit reset opt-in")
	dsn := os.Getenv(envName)
	var host, database string
	if dsn == "local" {
		pathKey := "VOICE_TEAM_TEST_SQLITE_PATH"
		if envName == "VOICE_TEAM_TEST_LOG_DSN" {
			pathKey = "VOICE_TEAM_TEST_LOG_SQLITE_PATH"
		}
		path := os.Getenv(pathKey)
		require.True(t, filepath.IsAbs(path), "SQLite fixture must have an absolute path")
		require.True(t, strings.HasPrefix(filepath.Base(path), "voicehardening_"), "SQLite fixture must have the voicehardening_ prefix")
		previousPath := common.SQLitePath
		common.SQLitePath = path
		t.Cleanup(func() { common.SQLitePath = previousPath })
	} else if strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://") {
		parsed, err := url.Parse(dsn)
		require.NoError(t, err)
		host, database = parsed.Hostname(), strings.TrimPrefix(parsed.Path, "/")
	} else {
		parsed, err := mysqldriver.ParseDSN(dsn)
		require.NoError(t, err)
		require.Equal(t, "tcp", parsed.Net)
		host, _, err = net.SplitHostPort(parsed.Addr)
		require.NoError(t, err)
		database = parsed.DBName
	}
	if dsn != "local" {
		require.True(t, net.ParseIP(host).IsLoopback(), "fixture database must use a literal loopback address")
		require.True(t, strings.HasPrefix(database, "voicehardening_"), "fixture database must have the voicehardening_ prefix")
	}
	db, databaseType, err := chooseDB(envName, false)
	require.NoError(t, err)
	if databaseType == common.DatabaseTypeSQLite {
		require.NoError(t, db.Exec("PRAGMA journal_mode = WAL").Error)
	}
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(4)
	t.Cleanup(func() { require.NoError(t, sqlDB.Close()) })
	return db, databaseType
}

func TestVoiceWalletEventsCoverPurchaseJoinUpgradeAndRefund(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000, 20_000_000)
	team, _, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	_, _, err = UpgradeVoiceTeamToSolo(1, team.Id)
	require.NoError(t, err)
	var events []VoiceWalletEvent
	require.NoError(t, DB.Order("id").Find(&events).Error)
	require.Len(t, events, 4)
	assert.Equal(t, []int64{-11_500_000, -11_500_000, 11_500_000, -23_000_000}, []int64{events[0].Delta, events[1].Delta, events[2].Delta, events[3].Delta})
	assert.Equal(t, 1, events[3].TeamSize, "solo top-up records the purchased team size")
	before := []int{voiceTeamUserQuota(t, 1), voiceTeamUserQuota(t, 2)}
	processed, err := RecoverVoiceWalletEvents(context.Background(), 10)
	require.NoError(t, err)
	assert.Equal(t, 4, processed)
	again, err := RecoverVoiceWalletEvents(context.Background(), 10)
	require.NoError(t, err)
	assert.Zero(t, again)
	assert.Equal(t, before, []int{voiceTeamUserQuota(t, 1), voiceTeamUserQuota(t, 2)}, "recovery projects effects but never changes money")
	var logs []Log
	require.NoError(t, LOG_DB.Where("wallet_event_id IS NOT NULL").Find(&logs).Error)
	assert.Len(t, logs, 4)
}

func TestVoiceTeamPurchaseRejectsMembershipAfterSnapshot(t *testing.T) {
	useVoiceTeamDB(t, 80_000_000)
	if !common.UsingMainDatabase(common.DatabaseTypeMySQL) {
		t.Skip("requires MySQL repeatable-read and two independent connections")
	}
	tx := DB.Begin()
	require.NoError(t, tx.Error)
	t.Cleanup(func() { tx.Rollback() })
	var plan SubscriptionPlan
	require.NoError(t, tx.First(&plan, voiceTeamTestPlanId).Error)
	_, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.Error(t, chargeVoiceTeamBuyerTx(tx, 1, 1), "membership committed after the snapshot must still block a second purchase")
	require.NoError(t, tx.Rollback().Error)
	assert.Equal(t, 45_500_000, voiceTeamUserQuota(t, 1))
}

func TestVoiceTeamJoinCountsTheLastCommittedMember(t *testing.T) {
	useVoiceTeamDB(t, 20_000_000, 20_000_000, 20_000_000)
	if !common.UsingMainDatabase(common.DatabaseTypeMySQL) {
		t.Skip("requires MySQL repeatable-read and two independent connections")
	}
	team, _, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	const callback = "test:join_after_team_lookup"
	joined := false
	require.NoError(t, DB.Callback().Query().After("gorm:query").Register(callback, func(query *gorm.DB) {
		lookup, ok := query.Statement.Dest.(*VoiceTeam)
		if !ok || lookup.Id != team.Id || joined {
			return
		}
		joined = true
		// Commit the second seat after the last buyer's initial lookup.
		_, _, joinErr := JoinVoiceTeam(2, team.InviteCode)
		if joinErr != nil {
			query.AddError(joinErr)
		}
	}))
	t.Cleanup(func() { DB.Callback().Query().Remove(callback) })
	formed, _, err := JoinVoiceTeam(3, team.InviteCode)
	require.NoError(t, err)
	require.True(t, joined)
	assert.Equal(t, VoiceTeamStatusProvisioning, formed.Status)
	require.NoError(t, SetVoiceTeamKeyId(formed.Id, "account1"))
	var subscriptions []UserSubscription
	require.NoError(t, DB.Where("plan_id = ?", voiceTeamTestPlanId).Find(&subscriptions).Error)
	assert.Len(t, subscriptions, 3)
}

func TestVoiceTeamActivationPreservesThePurchasedContract(t *testing.T) {
	for _, scenario := range []struct {
		name string
		solo bool
	}{
		{name: "last seat"},
		{name: "solo upgrade", solo: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			useVoiceTeamDB(t, 60_000_000, 30_000_000)
			team, _, err := CreateVoiceTeam(1, 2)
			require.NoError(t, err)
			_, err = VoicePackagePlan()
			require.NoError(t, err)
			// A different process updates the plan before this node's cache sees it.
			require.NoError(t, DB.Model(&SubscriptionPlan{}).Where("id = ?", team.PlanId).
				Updates(map[string]any{"price_amount": 80, "total_amount": 18_000_000, "duration_unit": "day", "duration_value": 1, "enabled": false}).Error)
			if scenario.solo {
				_, _, err = UpgradeVoiceTeamToSolo(1, team.Id)
				require.NoError(t, err)
				assert.Equal(t, 25_500_000, voiceTeamUserQuota(t, 1))
			} else {
				_, _, err = JoinVoiceTeam(2, team.InviteCode)
				require.NoError(t, err)
				assert.Equal(t, 30_000_000-team.ShareQuota, voiceTeamUserQuota(t, 2))
			}
			require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
			var subscriptions []UserSubscription
			require.NoError(t, DB.Where("plan_id = ?", team.PlanId).Find(&subscriptions).Error)
			wantSeats := 2
			if scenario.solo {
				wantSeats = 1
			}
			require.Len(t, subscriptions, wantSeats)
			for _, subscription := range subscriptions {
				assert.Equal(t, int64(9_000_000/wantSeats), subscription.AmountTotal)
				assert.Greater(t, subscription.EndTime-subscription.StartTime, int64(27*24*3600))
			}
		})
	}
}

func TestVoiceWalletEventEnqueueFailureRollsBackPurchase(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	require.NoError(t, DB.Migrator().DropTable(&VoiceWalletEvent{}))
	_, _, err := CreateVoiceTeam(1, 1)
	require.Error(t, err)
	assert.Equal(t, 40_000_000, voiceTeamUserQuota(t, 1))
	var count int64
	require.NoError(t, DB.Model(&VoiceTeam{}).Count(&count).Error)
	assert.Zero(t, count)
}

func TestVoiceWalletRefundDoesNotRequirePlanOnSale(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	require.NoError(t, DB.Model(&SubscriptionPlan{}).Where("id = ?", voiceTeamTestPlanId).Update("enabled", false).Error)
	InvalidateSubscriptionPlanCache(voiceTeamTestPlanId)
	require.NoError(t, DB.Model(&VoiceTeam{}).Where("id = ?", team.Id).Update("form_deadline", common.GetTimestamp()-1).Error)
	_, settled, err := RefundOverdueVoiceTeams(10)
	require.NoError(t, err)
	assert.Equal(t, 1, settled)
	assert.Equal(t, 40_000_000, voiceTeamUserQuota(t, 1))
}

func TestVoiceWalletRefundOverflowRemainsRetryable(t *testing.T) {
	useVoiceTeamDB(t, 20_000_000, 20_000_000)
	team, _, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	otherTeam, _, err := CreateVoiceTeam(2, 3)
	require.NoError(t, err)
	require.NoError(t, DB.Model(&VoiceTeam{}).Where("id IN ?", []int{team.Id, otherTeam.Id}).Update("form_deadline", common.GetTimestamp()-1).Error)
	require.NoError(t, DB.Model(&User{}).Where("id = ?", 1).Update("quota", common.MaxWalletQuota).Error)
	_, settled, err := RefundOverdueVoiceTeams(10)
	require.ErrorIs(t, err, ErrWalletQuotaLimitExceeded)
	assert.Equal(t, common.MaxWalletQuota, voiceTeamUserQuota(t, 1))
	assert.Equal(t, 1, settled)
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 2), "the other team's refund should complete")
	var member VoiceTeamMember
	require.NoError(t, DB.Where("team_id = ?", team.Id).First(&member).Error)
	assert.Zero(t, member.RefundedAt)
	require.NoError(t, DB.Model(&User{}).Where("id = ?", 1).Update("quota", common.MaxWalletQuota-member.PaidQuota).Error)
	_, settled, err = RefundOverdueVoiceTeams(10)
	require.NoError(t, err)
	assert.Equal(t, 1, settled)
	assert.Equal(t, common.MaxWalletQuota, voiceTeamUserQuota(t, 1))
}

func TestVoiceWalletRefundFailureRollsBackEarlierMembers(t *testing.T) {
	useVoiceTeamDB(t, 20_000_000, 20_000_000)
	team, _, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	require.NoError(t, DB.Model(&VoiceTeam{}).Where("id = ?", team.Id).Update("form_deadline", common.GetTimestamp()-1).Error)
	require.NoError(t, DB.Model(&User{}).Where("id = ?", 2).Update("quota", common.MaxWalletQuota).Error)
	_, _, err = RefundOverdueVoiceTeams(10)
	require.ErrorIs(t, err, ErrWalletQuotaLimitExceeded)
	assert.Equal(t, 8_500_000, voiceTeamUserQuota(t, 1), "the earlier member's refund is rolled back too")
	assert.Equal(t, common.MaxWalletQuota, voiceTeamUserQuota(t, 2))
	var count int64
	require.NoError(t, DB.Model(&VoiceTeamMember{}).Where("team_id = ? AND refunded_at <> 0", team.Id).Count(&count).Error)
	assert.Zero(t, count)
	require.NoError(t, DB.Model(&VoiceWalletEvent{}).Where("kind = ?", "refund").Count(&count).Error)
	assert.Zero(t, count, "no refund projection escapes a failed team transaction")
}

func TestVoiceWalletPurchaseAndRecoveryWithBatchEnabled(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000, 20_000_000, 20_000_000)
	resetBatchUpdateTestState(t)
	useUserCacheMiniRedis(t)
	common.BatchUpdateEnabled = true
	ctx := context.Background()

	_, err := GetUserCache(1)
	require.NoError(t, err)
	reserved, err := TryReserveUserQuota(1, 5_000_000)
	require.NoError(t, err)
	require.True(t, reserved)
	assert.Equal(t, 35_000_000, voiceTeamUserQuota(t, 1))

	team, _, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	_, _, err = UpgradeVoiceTeamToSolo(1, team.Id)
	require.NoError(t, err)
	assert.Equal(t, 500_000, voiceTeamUserQuota(t, 1))
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 2))

	due, _, err := CreateVoiceTeam(3, 2)
	require.NoError(t, err)
	require.NoError(t, DB.Model(due).Update("form_deadline", common.GetTimestamp()-1).Error)
	_, settled, err := RefundOverdueVoiceTeams(10)
	require.NoError(t, err)
	require.Equal(t, 1, settled)

	completed, err := RecoverVoiceWalletEvents(ctx, 10)
	require.NoError(t, err)
	require.Equal(t, 6, completed)
	completed, err = RecoverVoiceWalletEvents(ctx, 10)
	require.NoError(t, err)
	assert.Zero(t, completed)
	var logs int64
	require.NoError(t, LOG_DB.Model(&Log{}).Where("wallet_event_id IS NOT NULL").Count(&logs).Error)
	assert.EqualValues(t, 6, logs)

	batchUpdate()
	assert.Equal(t, 500_000, voiceTeamUserQuota(t, 1))
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 2))
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 3))
	cache, err := GetUserCache(1)
	require.NoError(t, err)
	assert.Equal(t, 500_000, cache.Quota)
}

func TestVoiceWalletEventRetryCannotDuplicateLogOrCompleteAnExpiredLease(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	_, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	var event VoiceWalletEvent
	require.NoError(t, DB.First(&event).Error)
	claimed, err := claimVoiceWalletEvent(context.Background(), event.ID)
	require.NoError(t, err)
	require.NotNil(t, claimed)
	duplicateClaim, err := claimVoiceWalletEvent(context.Background(), event.ID)
	require.NoError(t, err)
	assert.Nil(t, duplicateClaim)
	require.NoError(t, recordVoiceWalletLog(context.Background(), claimed))
	require.NoError(t, recordVoiceWalletLog(context.Background(), claimed), "crash after log insert can safely replay")
	corrupt := *claimed
	corrupt.Delta--
	assert.Error(t, recordVoiceWalletLog(context.Background(), &corrupt))
	require.NoError(t, DB.Model(&VoiceWalletEvent{}).Where("id = ?", event.ID).Update("lease_until", common.GetTimestamp()-1).Error)
	assert.ErrorIs(t, updateVoiceWalletClaim(context.Background(), claimed, map[string]any{"status": VoiceWalletEventComplete}), ErrVoiceWalletLeaseLost)
	processed, err := RecoverVoiceWalletEvents(context.Background(), 10)
	require.NoError(t, err)
	assert.Equal(t, 1, processed)
	var count int64
	require.NoError(t, LOG_DB.Model(&Log{}).Where("wallet_event_id = ?", event.EventKey).Count(&count).Error)
	assert.EqualValues(t, 1, count)
}

func TestVoiceWalletLogFailurePersistsForRecovery(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	_, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	logDB := LOG_DB
	LOG_DB = nil
	processed, err := RecoverVoiceWalletEvents(context.Background(), 10)
	LOG_DB = logDB
	require.Error(t, err)
	assert.Zero(t, processed)
	var event VoiceWalletEvent
	require.NoError(t, DB.First(&event).Error)
	assert.Equal(t, VoiceWalletEventPending, event.Status)
	assert.Equal(t, 1, event.Attempts)
	assert.NotEmpty(t, event.LastError)
	assert.Greater(t, event.AvailableAt, common.GetTimestamp())
	require.NoError(t, DB.Model(&event).Update("available_at", 0).Error)
	processed, err = RecoverVoiceWalletEvents(context.Background(), 10)
	require.NoError(t, err)
	assert.Equal(t, 1, processed)
	assert.Equal(t, 5_500_000, voiceTeamUserQuota(t, 1))
}

func TestVoiceWalletRepeatedFailuresRemainVisibleAndStopAutomaticRetry(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	_, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	var event VoiceWalletEvent
	require.NoError(t, DB.First(&event).Error)
	require.NoError(t, DB.Model(&event).Update("attempts", 11).Error)
	logDB := LOG_DB
	LOG_DB = nil
	_, err = RecoverVoiceWalletEvents(context.Background(), 10)
	LOG_DB = logDB
	require.Error(t, err)
	require.NoError(t, DB.First(&event, event.ID).Error)
	assert.Equal(t, VoiceWalletEventBlocked, event.Status)
	assert.Equal(t, 12, event.Attempts)
	assert.NotEmpty(t, event.LastError)
	require.NoError(t, DB.Model(&event).Update("available_at", 0).Error)
	processed, err := RecoverVoiceWalletEvents(context.Background(), 10)
	require.NoError(t, err)
	assert.Zero(t, processed)
	assert.Equal(t, 5_500_000, voiceTeamUserQuota(t, 1))
}

func TestVoiceWalletEnqueueRejectsConflictingIdentity(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	var member VoiceTeamMember
	require.NoError(t, DB.Where("team_id = ?", team.Id).First(&member).Error)
	require.NoError(t, DB.Transaction(func(tx *gorm.DB) error {
		return enqueueVoiceWalletEventTx(tx, team, &member, "debit", -int64(member.PaidQuota))
	}))
	err = DB.Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&User{}).Where("id = ?", 1).Update("quota", 1).Error; err != nil {
			return err
		}
		return enqueueVoiceWalletEventTx(tx, team, &member, "debit", -1)
	})
	require.Error(t, err)
	assert.False(t, errors.Is(err, gorm.ErrRecordNotFound))
	assert.Equal(t, 5_500_000, voiceTeamUserQuota(t, 1))
}

func TestVoiceWalletStaleCacheCannotAuthorizeOverspend(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	useUserCacheMiniRedis(t)
	var before User
	require.NoError(t, DB.First(&before, 1).Error)
	require.NoError(t, populateUserCache(before))
	_, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	reserved, err := TryReserveUserQuota(1, 10_000_000)
	require.NoError(t, err)
	assert.False(t, reserved, "the pre-purchase cache cannot authorize more than the committed database balance")
	assert.Equal(t, 5_500_000, voiceTeamUserQuota(t, 1))
	_, err = RecoverVoiceWalletEvents(context.Background(), 10)
	require.NoError(t, err)
	cached, err := GetUserCache(1)
	require.NoError(t, err)
	assert.Equal(t, 5_500_000, cached.Quota)
	reserved, err = TryReserveUserQuota(1, 5_000_000)
	require.NoError(t, err)
	assert.True(t, reserved)
	assert.Equal(t, 500_000, voiceTeamUserQuota(t, 1))
}

func TestVoiceWalletProjectionAfterHydrationDoesNotApplyDeltaTwice(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	useUserCacheMiniRedis(t)
	_, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	cached, err := GetUserCache(1)
	require.NoError(t, err)
	assert.Equal(t, 5_500_000, cached.Quota)
	_, err = RecoverVoiceWalletEvents(context.Background(), 10)
	require.NoError(t, err)
	cached, err = GetUserCache(1)
	require.NoError(t, err)
	assert.Equal(t, 5_500_000, cached.Quota)
}

func voiceTeamUserQuota(t *testing.T, userId int) int {
	t.Helper()
	var user User
	require.NoError(t, DB.Select("quota").Where("id = ?", userId).First(&user).Error)
	return user.Quota
}

func TestVoiceTeamShareSplitsPriceAndSlots(t *testing.T) {
	useVoiceTeamDB(t)
	plan := &SubscriptionPlan{PriceAmount: 69}
	cases := []struct {
		size  int
		money float64
		quota int
		slots int
	}{
		{1, 69, 34_500_000, 30},
		{2, 34.5, 17_250_000, 15},
		{3, 23, 11_500_000, 10},
	}
	for _, tc := range cases {
		money, quota, err := VoiceTeamShare(plan, tc.size)
		require.NoError(t, err)
		assert.Equal(t, tc.money, money, "money for %d", tc.size)
		assert.Equal(t, tc.quota, quota, "quota for %d", tc.size)
		assert.Equal(t, tc.slots, VoiceTeamSlots(tc.size), "slots for %d", tc.size)
	}

	// A price that does not split evenly rounds each share up, so the team
	// never pays less than the plan.
	_, quota, err := VoiceTeamShare(&SubscriptionPlan{PriceAmount: 10}, 3)
	require.NoError(t, err)
	assert.Equal(t, 1_666_667, quota)
	assert.GreaterOrEqual(t, 3*quota, 5_000_000)

	for _, size := range []int{0, 4} {
		_, _, err := VoiceTeamShare(plan, size)
		assert.EqualError(t, err, "A team has one to three people")
	}
}

func TestVoiceTeamOfThreeFormsWhenTheLastSeatIsPaid(t *testing.T) {
	useVoiceTeamDB(t, 20_000_000, 20_000_000, 20_000_000, 20_000_000)

	team, charges, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	assert.Equal(t, VoiceTeamStatusForming, team.Status)
	assert.Equal(t, []VoiceTeamCharge{{UserId: 1, Quota: 11_500_000}}, charges)
	assert.Equal(t, 8_500_000, voiceTeamUserQuota(t, 1))
	assert.Equal(t, OfficialCloneMaxPerUser, OfficialCloneLimitForUser(1), "no entitlement before the team forms")

	_, _, err = CreateVoiceTeam(1, 2)
	assert.EqualError(t, err, "You already have a voice package or an open team")
	assert.Equal(t, 8_500_000, voiceTeamUserQuota(t, 1), "a refused purchase charges nothing")

	team, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	assert.Equal(t, VoiceTeamStatusForming, team.Status)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	assert.EqualError(t, err, "You are already in this team")

	team, charges, err = JoinVoiceTeam(3, team.InviteCode)
	require.NoError(t, err)
	assert.Equal(t, VoiceTeamStatusProvisioning, team.Status)
	assert.Equal(t, []VoiceTeamCharge{{UserId: 3, Quota: 11_500_000}}, charges)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	require.NoError(t, DB.First(team, team.Id).Error)
	assert.Greater(t, team.EndTime, team.StartTime)

	_, _, err = JoinVoiceTeam(4, team.InviteCode)
	assert.EqualError(t, err, "This team is no longer taking members")
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 4))

	var subs []UserSubscription
	require.NoError(t, DB.Where("plan_id = ?", voiceTeamTestPlanId).Order("user_id ASC").Find(&subs).Error)
	require.Len(t, subs, 3)
	for i, sub := range subs {
		assert.Equal(t, i+1, sub.UserId)
		assert.EqualValues(t, 3_000_000, sub.AmountTotal, "each member holds a third of the characters")
		assert.Equal(t, VoiceTeamSubscription, sub.Source)
		assert.Equal(t, team.EndTime, sub.EndTime, "members share one period")
	}
	for userId := 1; userId <= 3; userId++ {
		assert.Equal(t, 10, VoicePackageCloneLimitForUser(userId))
		assert.EqualValues(t, 10, VoicePackageMaxOpsForUser(userId))
		assert.Equal(t, OfficialCloneMaxPerUser, OfficialCloneLimitForUser(userId), "the ordinary route keeps its own cap")
		assert.EqualValues(t, OfficialCloneMaxOps, OfficialCloneMaxOpsForUser(userId))
	}
	require.NoError(t, DB.Model(&VoiceTeam{}).Where("id = ?", team.Id).Updates(map[string]any{
		"clone_slots": 6,
		"max_ops":     9,
	}).Error)
	assert.Equal(t, 2, VoicePackageCloneLimitForUser(1), "a frozen package limit is not raised to the ordinary minimum")
	assert.EqualValues(t, 3, VoicePackageMaxOpsForUser(1), "a frozen package operation budget is enforced exactly")
	assert.Equal(t, OfficialCloneMaxPerUser, OfficialCloneLimitForUser(4))
	assert.EqualValues(t, OfficialCloneMaxOps, OfficialCloneMaxOpsForUser(4))
}

func TestVoiceTeamPastItsDeadlineRefundsEveryShare(t *testing.T) {
	useVoiceTeamDB(t, 20_000_000, 20_000_000)

	team, _, err := CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	require.NoError(t, DB.Model(&VoiceTeam{}).Where("id = ?", team.Id).Update("form_deadline", common.GetTimestamp()-1).Error)

	refunds, settled, err := RefundOverdueVoiceTeams(10)
	require.NoError(t, err)
	assert.Equal(t, 1, settled)
	assert.ElementsMatch(t, []VoiceTeamCharge{
		{UserId: 1, Quota: 11_500_000, Refund: true},
		{UserId: 2, Quota: 11_500_000, Refund: true},
	}, refunds)
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 1))
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 2))

	var stored VoiceTeam
	require.NoError(t, DB.First(&stored, team.Id).Error)
	assert.Equal(t, VoiceTeamStatusRefunded, stored.Status)

	again, settled, err := RefundOverdueVoiceTeams(10)
	require.NoError(t, err)
	assert.Zero(t, settled)
	assert.Empty(t, again, "a refunded team is never refunded twice")

	_, _, err = CreateVoiceTeam(1, 3)
	assert.NoError(t, err, "a refunded member may buy again")
}

func TestVoiceTeamLeaderCanStopWaitingAndBuyAlone(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000, 20_000_000)

	team, _, err := CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	_, _, err = UpgradeVoiceTeamToSolo(2, team.Id)
	assert.EqualError(t, err, "Only the team leader can do this")

	team, charges, err := UpgradeVoiceTeamToSolo(1, team.Id)
	require.NoError(t, err)
	assert.Equal(t, VoiceTeamStatusProvisioning, team.Status)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	assert.Equal(t, 1, team.Size)
	assert.Equal(t, []VoiceTeamCharge{{UserId: 1, Quota: 17_250_000}}, charges)
	assert.Equal(t, 40_000_000-34_500_000, voiceTeamUserQuota(t, 1), "the leader pays the full price in total")
	assert.Equal(t, 30, VoicePackageCloneLimitForUser(1))

	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	assert.EqualError(t, err, "This team is no longer taking members")

	// With a friend already in, upgrading refunds the friend.
	useVoiceTeamDB(t, 40_000_000, 20_000_000)
	team, _, err = CreateVoiceTeam(1, 3)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	team, charges, err = UpgradeVoiceTeamToSolo(1, team.Id)
	require.NoError(t, err)
	assert.ElementsMatch(t, []VoiceTeamCharge{
		{UserId: 2, Quota: 11_500_000, Refund: true},
		{UserId: 1, Quota: 23_000_000},
	}, charges)
	assert.Equal(t, 20_000_000, voiceTeamUserQuota(t, 2))
	ids, err := VoiceTeamMemberIds(team.Id)
	require.NoError(t, err)
	assert.Equal(t, []int{1}, ids)
}

func TestVoiceTeamWithoutEnoughBalanceChangesNothing(t *testing.T) {
	useVoiceTeamDB(t, 1_000_000)

	_, _, err := CreateVoiceTeam(1, 3)
	assert.EqualError(t, err, "Insufficient balance")
	assert.Equal(t, 1_000_000, voiceTeamUserQuota(t, 1))
	var count int64
	require.NoError(t, DB.Model(&VoiceTeam{}).Count(&count).Error)
	assert.Zero(t, count)

	operation_setting.GetVoicePackageSetting().PlanId = 0
	_, _, err = CreateVoiceTeam(1, 1)
	assert.EqualError(t, err, "Voice packages are not on sale yet")
}

func TestVoiceTeamPaidPackageWaitsForAccount(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	assert.Equal(t, "provisioning", team.Status)
	assert.Zero(t, team.StartTime)
	assert.Zero(t, team.EndTime)
	var subscriptions int64
	require.NoError(t, DB.Model(&UserSubscription{}).Count(&subscriptions).Error)
	assert.Zero(t, subscriptions)
}

func TestVoiceTeamExpiredInviteCannotBecomeSolo(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	require.NoError(t, DB.Model(team).Update("form_deadline", common.GetTimestamp()-1).Error)
	before := voiceTeamUserQuota(t, 1)
	_, _, err = UpgradeVoiceTeamToSolo(1, team.Id)
	require.Error(t, err)
	assert.Equal(t, before, voiceTeamUserQuota(t, 1))
}

func TestVoiceTeamRenewalKeepsCurrentPeriodAndTransfersAccount(t *testing.T) {
	useVoiceTeamDB(t, 100_000_000, 100_000_000, 100_000_000)
	team, _, err := CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	require.NoError(t, DB.First(team, team.Id).Error)
	key, plaintext, err := CreateVoicePackageKey(1, "retained")
	require.NoError(t, err)
	revoked, _, err := CreateVoicePackageKey(1, "revoked")
	require.NoError(t, err)
	require.NoError(t, RevokeVoicePackageKey(1, revoked.Id))
	reservation, err := ReserveVoiceTeamChars(1, team.Id, 42)
	require.NoError(t, err)
	originalMember, err := GetVoiceTeamMembership(team.Id, 1)
	require.NoError(t, err)
	started, err := BeginVoicePackageSpeechRequest(1, team.Id, originalMember.Id, "pending-across-renewal", strings.Repeat("a", 64), 42)
	require.NoError(t, err)
	require.True(t, started.Started)
	beforeEnd := team.EndTime
	_, err = RenewVoiceTeam(2, team.Id)
	assert.EqualError(t, err, "Only the team leader can do this")
	_, err = RenewVoiceTeam(1, team.Id, VoiceTeamPurchaseConfirmation{ShareQuota: 1})
	require.Error(t, err)
	assert.Equal(t, 82_750_000, voiceTeamUserQuota(t, 1))
	next, err := RenewVoiceTeam(1, team.Id, VoiceTeamPurchaseConfirmation{ShareQuota: team.ShareQuota})
	require.NoError(t, err)
	assert.Equal(t, VoiceTeamStatusForming, next.Status)
	assert.Equal(t, team.Id, next.PreviousTeamId)
	assert.Equal(t, team.PlacementName(), next.PlacementName())
	again, err := RenewVoiceTeam(1, team.Id, VoiceTeamPurchaseConfirmation{ShareQuota: team.ShareQuota})
	require.NoError(t, err)
	assert.Equal(t, next.Id, again.Id)
	assert.Equal(t, 65_500_000, voiceTeamUserQuota(t, 1))
	_, _, err = JoinVoiceTeam(3, next.InviteCode)
	assert.EqualError(t, err, "Only original team members can renew this package")
	assert.Equal(t, 100_000_000, voiceTeamUserQuota(t, 3))
	visible, err := ListVoiceTeamsForUser(2, 10)
	require.NoError(t, err)
	assert.Len(t, visible, 2, "an original member sees the unpaid renewal")
	next, _, err = JoinVoiceTeam(2, next.InviteCode)
	require.NoError(t, err)
	assert.Equal(t, VoiceTeamStatusQueued, next.Status)
	assert.Zero(t, next.StartTime)
	assert.Zero(t, next.EndTime)
	require.NoError(t, DB.First(team, team.Id).Error)
	assert.Equal(t, beforeEnd, team.EndTime)
	_, err = CancelVoiceTeam(1, next.Id)
	require.Error(t, err)
	_, err = RenewVoiceTeam(1, next.Id)
	require.Error(t, err, "a queued order cannot create another queue")
	var subscriptions int64
	require.NoError(t, DB.Model(&UserSubscription{}).Count(&subscriptions).Error)
	assert.EqualValues(t, 2, subscriptions)
	cutover := common.GetTimestamp() - 1
	require.NoError(t, DB.Model(team).Update("end_time", cutover).Error)
	var protected []int
	require.NoError(t, activeVoiceTeamMembers(common.GetTimestamp()).Pluck("voice_team_members.user_id", &protected).Error)
	assert.ElementsMatch(t, []int{1, 2}, protected, "paid renewals must retain stow protection before the worker advances")
	_, _, _, err = AuthenticateVoicePackageKey(plaintext)
	require.NoError(t, err, "normal key use must activate the paid renewal without waiting for the worker")
	require.NoError(t, DB.First(next, next.Id).Error)
	assert.Equal(t, VoiceTeamStatusActive, next.Status)
	assert.GreaterOrEqual(t, next.StartTime, cutover)
	assert.LessOrEqual(t, next.StartTime, common.GetTimestamp())
	assert.Equal(t, "account1", next.KeyId)
	_, active, member, err := AuthenticateVoicePackageKey(plaintext)
	require.NoError(t, err)
	assert.Equal(t, next.Id, active.Id)
	require.NoError(t, DB.First(key, key.Id).Error)
	assert.Equal(t, member.Id, key.MemberId)
	_, err = BeginVoicePackageSpeechRequest(1, next.Id, member.Id, "pending-across-renewal", strings.Repeat("b", 64), 42)
	assert.ErrorIs(t, err, ErrVoicePackageRequestConflict, "a request ID cannot be reused for different input")
	replayed, err := BeginVoicePackageSpeechRequest(1, next.Id, member.Id, "pending-across-renewal", strings.Repeat("a", 64), 42)
	require.NoError(t, err)
	assert.False(t, replayed.Started)
	assert.Equal(t, VoicePackageSpeechInProgress, replayed.Status)
	require.NoError(t, DB.First(revoked, revoked.Id).Error)
	assert.Equal(t, team.Id, revoked.TeamId)
	assert.Positive(t, revoked.RevokedAt)
	// An old in-flight request may release only its old subscription ledger.
	newReservation, err := ReserveVoiceTeamChars(1, next.Id, 9)
	require.NoError(t, err)
	assert.NotEqual(t, reservation.SubscriptionId, newReservation.SubscriptionId)
	require.NoError(t, releaseVoiceTeamChars(DB, reservation))
	usage, err := VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	assert.Equal(t, 9, usage.CharsUsed)
	unsettled, err := ListUnsettledVoiceTeams(10)
	require.NoError(t, err)
	assert.Empty(t, unsettled, "renewed account and clones must not be released or stowed")
	_, err = ExpireEndedVoiceTeams(10)
	require.NoError(t, err)
	require.NoError(t, DB.Model(&UserSubscription{}).Count(&subscriptions).Error)
	assert.EqualValues(t, 4, subscriptions, "retry cannot grant a period twice")
}

func TestVoiceTeamCancellationAndUnpaidRenewalRefund(t *testing.T) {
	useVoiceTeamDB(t, 100_000_000, 100_000_000)
	team, _, err := CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	_, err = CancelVoiceTeam(2, team.Id)
	assert.EqualError(t, err, "Only the team leader can do this")
	claimed, err := ClaimVoiceTeamProvisioning(team.Id)
	require.NoError(t, err)
	require.NotEmpty(t, claimed)
	_, err = CancelVoiceTeam(1, team.Id)
	assert.EqualError(t, err, "Your package is being activated. Try again shortly")
	require.NoError(t, ReleaseVoiceTeamProvisioning(team.Id, claimed))
	_, err = CancelVoiceTeam(1, team.Id)
	require.NoError(t, err)
	_, err = CancelVoiceTeam(1, team.Id)
	require.NoError(t, err)
	assert.Equal(t, 100_000_000, voiceTeamUserQuota(t, 1))
	assert.Equal(t, 100_000_000, voiceTeamUserQuota(t, 2))
	require.Error(t, SetVoiceTeamKeyId(team.Id, "account1"))
	team, _, err = CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	next, err := RenewVoiceTeam(1, team.Id)
	require.NoError(t, err)
	require.NoError(t, DB.Model(next).Update("form_deadline", common.GetTimestamp()-1).Error)
	_, settled, err := RefundOverdueVoiceTeams(10)
	require.NoError(t, err)
	assert.Equal(t, 1, settled)
	assert.Equal(t, 82_750_000, voiceTeamUserQuota(t, 1))
	active, err := ActiveVoiceTeamForUser(1)
	require.NoError(t, err)
	require.NotNil(t, active)
	assert.Equal(t, team.Id, active.Id)
	assert.Equal(t, "account1", active.KeyId)
}

func TestVoiceTeamExpiredClaimCannotClearOrActivateANewerLease(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	oldToken, err := ClaimVoiceTeamProvisioning(team.Id)
	require.NoError(t, err)
	require.NotEmpty(t, oldToken)
	require.NoError(t, DB.Model(team).Update("claim_until", common.GetTimestamp()-1).Error)
	newToken, err := ClaimVoiceTeamProvisioning(team.Id)
	require.NoError(t, err)
	require.NotEmpty(t, newToken)
	assert.NotEqual(t, oldToken, newToken)
	require.NoError(t, ReleaseVoiceTeamProvisioning(team.Id, oldToken))
	require.Error(t, SetVoiceTeamKeyId(team.Id, "account1", oldToken))
	_, err = CancelVoiceTeam(1, team.Id)
	require.Error(t, err)
	require.NoError(t, ReleaseVoiceTeamProvisioning(team.Id, newToken))
	_, err = CancelVoiceTeam(1, team.Id)
	require.NoError(t, err)
	require.Error(t, SetVoiceTeamKeyId(team.Id, "account1", newToken))
	unsettled, err := ListUnsettledVoiceTeams(10)
	require.NoError(t, err)
	require.Len(t, unsettled, 1, "unrecorded remote claims must still be released by placement")
	assert.Equal(t, VoiceTeamStatusRefunded, unsettled[0].Status)
	assert.Empty(t, unsettled[0].KeyId)
}

func TestVoiceTeamLegacyContractBackfillPreservesPaidPeriod(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	require.NoError(t, DB.First(team, team.Id).Error)
	originalDuration := team.EndTime - team.StartTime
	require.NoError(t, DB.Model(team).Updates(map[string]any{"contract_json": "", "key_id": ""}).Error)
	require.NoError(t, DB.Model(&SubscriptionPlan{}).Where("id = ?", team.PlanId).Updates(map[string]any{"price_amount": 100, "duration_unit": "day", "duration_value": 1, "total_amount": 99}).Error)
	require.NoError(t, BackfillVoiceTeamContracts(10))
	require.NoError(t, DB.First(team, team.Id).Error)
	contract, err := team.PurchaseContract(nil)
	require.NoError(t, err)
	assert.Equal(t, 34_500_000, contract.FullQuota)
	assert.Equal(t, int64(9_000_000), contract.Plan.TotalAmount)
	assert.Equal(t, originalDuration, contract.Plan.CustomSeconds)
	assert.Equal(t, VoiceTeamStatusActive, team.Status, "legacy paid time is preserved, not restarted")
	assert.Equal(t, originalDuration, team.EndTime-team.StartTime)
	var sub UserSubscription
	require.NoError(t, DB.Where("user_id = 1").First(&sub).Error)
	assert.Equal(t, "active", sub.Status)
	require.NoError(t, BackfillVoiceTeamContracts(10))
	require.NoError(t, DB.Model(&UserSubscription{}).Where("id = ?", sub.Id).Update("amount_used", 123).Error)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	require.NoError(t, DB.First(team, team.Id).Error)
	assert.Equal(t, originalDuration, team.EndTime-team.StartTime)
	require.NoError(t, DB.First(&sub, sub.Id).Error)
	assert.Equal(t, "active", sub.Status)
	assert.EqualValues(t, 9_000_000, sub.AmountTotal)
	assert.EqualValues(t, 123, sub.AmountUsed, "binding a legacy account must not replenish used quota")
}

func TestVoiceTeamQuoteRejectsSamePriceWithChangedTerms(t *testing.T) {
	useVoiceTeamDB(t, 100_000_000)
	plan, err := VoicePackagePlan()
	require.NoError(t, err)
	version, err := VoiceTeamQuoteVersion(plan, 1)
	require.NoError(t, err)
	operation_setting.GetVoicePackageSetting().Chars = 60_000
	_, _, err = CreateVoiceTeam(1, 1, VoiceTeamPurchaseConfirmation{ShareQuota: 34_500_000, QuoteVersion: version})
	require.Error(t, err)
	assert.Equal(t, 100_000_000, voiceTeamUserQuota(t, 1))
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	version, err = VoiceTeamQuoteVersion(plan, 1)
	require.NoError(t, err)
	require.NoError(t, DB.Model(&SubscriptionPlan{}).Where("id = ?", plan.Id).Updates(map[string]any{"duration_unit": "day", "duration_value": 1}).Error)
	_, err = RenewVoiceTeam(1, team.Id, VoiceTeamPurchaseConfirmation{ShareQuota: 34_500_000, QuoteVersion: version})
	require.Error(t, err)
	assert.Equal(t, 65_500_000, voiceTeamUserQuota(t, 1))
	operation_setting.GetVoicePackageSetting().PlanId = 0
	_, err = RenewVoiceTeam(1, team.Id)
	assert.EqualError(t, err, "Voice packages are not on sale yet")
	assert.Equal(t, 65_500_000, voiceTeamUserQuota(t, 1))
}

func TestVoiceTeamSubscriptionResetKeepsPurchasedSchedule(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	var sub UserSubscription
	require.NoError(t, DB.Where("user_id = 1").First(&sub).Error)
	now := common.GetTimestamp()
	sub.StartTime, sub.AmountUsed = now-48*3600, 123
	require.NoError(t, DB.Save(&sub).Error)
	plan, err := VoicePackagePlan()
	require.NoError(t, err)
	plan.QuotaResetPeriod = SubscriptionResetDaily
	require.NoError(t, DB.Transaction(func(tx *gorm.DB) error { return maybeResetUserSubscriptionWithPlanTx(tx, &sub, plan, now) }))
	require.NoError(t, DB.First(&sub, sub.Id).Error)
	assert.EqualValues(t, 123, sub.AmountUsed)
	assert.Zero(t, sub.NextResetTime)
}

func TestVoiceTeamHistoryCannotHideCurrentPackage(t *testing.T) {
	useVoiceTeamDB(t, 100_000_000, 100_000_000)
	team, _, err := CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	for range 11 {
		next, err := RenewVoiceTeam(1, team.Id)
		require.NoError(t, err)
		_, err = CancelVoiceTeam(1, next.Id)
		require.NoError(t, err)
	}
	for _, userId := range []int{1, 2} {
		teams, err := ListVoiceTeamsForUser(userId, 10)
		require.NoError(t, err)
		require.Len(t, teams, 11)
		assert.Equal(t, team.Id, teams[0].Id)
		assert.Equal(t, VoiceTeamStatusActive, teams[0].Status)
	}
}

func TestVoiceTeamEndKeepsTheMostRecentClonesWithinTheBaseLimit(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000, 0)
	now := common.GetTimestamp()
	day := int64(24 * 60 * 60)
	for _, voice := range []*UserVoice{
		{UserId: 1, VoiceId: "member-old", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 30*day},
		{UserId: 1, VoiceId: "member-recent", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 30*day, LastUsedAt: now - day},
		{UserId: 1, VoiceId: "member-middle", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 20*day},
		{UserId: 1, VoiceId: "member-design", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Source: VoiceSourceDesign, CreatedAt: now - 40*day},
		{UserId: 1, VoiceId: "member-stowed", Engine: VoiceEngineOfficial, Status: VoiceStatusStowed, CreatedAt: now - 50*day},
		{UserId: 1, VoiceId: "member-private", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Group: ElevenLabsCloneGroup, CreatedAt: now - 40*day},
		{UserId: 1, VoiceId: "member-private-old", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Group: ElevenLabsCloneGroup, CreatedAt: now - 50*day},
		{UserId: 2, VoiceId: "outsider-old", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 30*day},
	} {
		require.NoError(t, DB.Create(voice).Error)
	}

	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)

	// While the package runs, idle clones of its members are not stowed.
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	picked, err := PickStowableOfficialClones(now-OfficialCloneIdleForStow, 10)
	require.NoError(t, err)
	require.Len(t, picked, 1)
	assert.Equal(t, "outsider-old", picked[0].VoiceId)

	require.NoError(t, DB.Model(&VoiceTeam{}).Where("id = ?", team.Id).Update("end_time", now-1).Error)
	expired, err := ExpireEndedVoiceTeams(10)
	require.NoError(t, err)
	require.Len(t, expired, 1)
	assert.Equal(t, OfficialCloneMaxPerUser, OfficialCloneLimitForUser(1))

	extra, err := PickOfficialClonesBeyond(1, OfficialCloneLimitForUser(1))
	require.NoError(t, err)
	names := make([]string, 0, len(extra))
	for _, voice := range extra {
		names = append(names, voice.VoiceId)
	}
	assert.Equal(t, []string{"member-middle", "member-old"}, names, "the most recently used clone stays; design voices are never stowed")

	private, err := PickOfficialClonesBeyondForGroup(1, ElevenLabsCloneGroup, OfficialCloneMaxPerUser)
	require.NoError(t, err)
	require.Len(t, private, 1)
	assert.Equal(t, "member-private-old", private[0].VoiceId, "private package cleanup stays on its own adapter")

	unsettled, err := ListUnsettledVoiceTeams(10)
	require.NoError(t, err)
	require.Len(t, unsettled, 1)
	require.NoError(t, MarkVoiceTeamSettled(team.Id))
	unsettled, err = ListUnsettledVoiceTeams(10)
	require.NoError(t, err)
	assert.Empty(t, unsettled)

	again, err := ExpireEndedVoiceTeams(10)
	require.NoError(t, err)
	assert.Empty(t, again)
}

func TestVoicePackageKeysAreHashedBoundAndRevocable(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))

	key, plaintext, err := CreateVoicePackageKey(1, "client")
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(plaintext, VoicePackageKeyPrefix))
	assert.NotEqual(t, plaintext, key.KeyHash)
	assert.Equal(t, HashVoicePackageKey(plaintext), key.KeyHash)

	authenticated, authenticatedTeam, member, err := AuthenticateVoicePackageKey(plaintext)
	require.NoError(t, err)
	assert.Equal(t, key.Id, authenticated.Id)
	assert.Equal(t, team.Id, authenticatedTeam.Id)
	assert.Equal(t, key.MemberId, member.Id)

	listed, err := ListVoicePackageKeys(1)
	require.NoError(t, err)
	require.Len(t, listed, 1)
	assert.Empty(t, listed[0].KeyHash, "API listings never expose even the hash")

	require.NoError(t, RevokeVoicePackageKey(1, key.Id))
	_, _, _, err = AuthenticateVoicePackageKey(plaintext)
	assert.Error(t, err)

	for range VoicePackageKeysPerUser {
		_, _, err = CreateVoicePackageKey(1, "client")
		require.NoError(t, err)
	}
	_, _, err = CreateVoicePackageKey(1, "overflow")
	assert.ErrorContains(t, err, "at most five")
}

func TestVoicePackageMyCloneFindsPrivateWorkbenchVoice(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	require.NoError(t, DB.Create(&UserVoice{
		UserId: 1, VoiceId: "private-site", UpstreamVoiceId: "private-upstream", VoiceName: "Private",
		Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Group: ElevenLabsCloneGroup,
	}).Error)
	upstream, err := ResolveVoicePackageVoice(1, "my-clone")
	require.NoError(t, err)
	assert.Equal(t, "private-upstream", upstream)

	require.NoError(t, DB.Create(&UserVoice{
		UserId: 1, VoiceId: "ordinary-site", UpstreamVoiceId: "ordinary-upstream", VoiceName: "Ordinary",
		Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Group: OfficialCloneGroup,
	}).Error)
	_, err = ResolveVoicePackageVoice(1, "ordinary-site")
	assert.Error(t, err, "package speech cannot use a voice from the ordinary shared route")
	_, err = ResolveVoicePackageVoice(1, "Ordinary")
	assert.Error(t, err)
}

func TestVoicePackageCharsSplitAndRelease(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000, 40_000_000)
	require.NoError(t, DB.Create(&VoiceCloneOp{UserId: 1, VoiceId: "old", Kind: VoiceCloneOpCreate, CreatedAt: common.GetTimestamp() - 3600}).Error)
	team, _, err := CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	// The paid allowances are frozen before the second member joins.
	operation_setting.GetVoicePackageSetting().Chars = 240000
	operation_setting.GetVoicePackageSetting().CloneSlots = 3
	operation_setting.GetVoicePackageSetting().MaxOps = 3
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	assert.Equal(t, 15, VoicePackageCloneLimitForUser(1))
	assert.EqualValues(t, 15, VoicePackageMaxOpsForUser(1))
	assert.Equal(t, OfficialCloneMaxPerUser, OfficialCloneLimitForUser(1))
	assert.EqualValues(t, OfficialCloneMaxOps, OfficialCloneMaxOpsForUser(1))
	opsSince, err := CountVoiceCloneOpsSince(1, ElevenLabsCloneGroup, VoicePackageOpsWindowStartForUser(1, common.GetTimestamp()))
	require.NoError(t, err)
	assert.Zero(t, opsSince, "operations before the package do not spend its allowance")
	ordinaryOps, err := CountVoiceCloneOpsSince(1, OfficialCloneGroup, OfficialCloneOpsWindowStartForUser(1, common.GetTimestamp()))
	require.NoError(t, err)
	assert.EqualValues(t, 1, ordinaryOps, "the ordinary route keeps its rolling window")

	reservation, err := ReserveVoiceTeamChars(1, team.Id, 60_000)
	require.NoError(t, err)
	require.NotNil(t, reservation)
	_, err = ReserveVoiceTeamChars(1, team.Id, 1)
	var exhausted *VoiceTeamCharsExhaustedError
	assert.ErrorAs(t, err, &exhausted)
	assert.Equal(t, 60_000, exhausted.Limit)

	// The other member has an independent share.
	_, err = ReserveVoiceTeamChars(2, team.Id, 60_000)
	assert.NoError(t, err)

	require.NoError(t, ReleaseVoiceTeamChars(reservation))
	_, err = ReserveVoiceTeamChars(1, team.Id, 60_000)
	assert.NoError(t, err)
}

func TestVoiceTeamInviteWaitsForTheAccountAndKeepsTheSubmittedAddress(t *testing.T) {
	useVoiceTeamDB(t, 40_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.Equal(t, VoiceTeamStatusProvisioning, team.Status)

	candidates, err := ListVoiceTeamInviteCandidates(team.Id)
	require.NoError(t, err)
	assert.Empty(t, candidates, "nothing to invite before the member offers an address")

	stored, err := SetVoiceTeamMemberInvite(team.Id, 1, "member@example.com")
	require.NoError(t, err)
	require.NotNil(t, stored)
	candidates, err = ListVoiceTeamInviteCandidates(team.Id)
	require.NoError(t, err)
	require.Len(t, candidates, 1)
	assert.Equal(t, VoiceTeamInviteWaiting, candidates[0].InviteStatus)
	pending, err := ListVoiceTeamsWithPendingInvites(10)
	require.NoError(t, err)
	assert.Empty(t, pending, "an unbound package cannot send invitations yet")
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "deadbeef"))
	pending, err = ListVoiceTeamsWithPendingInvites(10)
	require.NoError(t, err)
	require.Len(t, pending, 1)
	assert.Equal(t, team.Id, pending[0].Id)

	require.NoError(t, SetVoiceTeamMemberInviteResult(team.Id, 1, "member@example.com", VoiceTeamInviteSent, ""))
	member, err := GetVoiceTeamMembership(team.Id, 1)
	require.NoError(t, err)
	require.NotNil(t, member)
	assert.Equal(t, VoiceTeamInviteSent, member.InviteStatus)
	assert.NotZero(t, member.InviteSentAt)
	candidates, err = ListVoiceTeamInviteCandidates(team.Id)
	require.NoError(t, err)
	assert.Empty(t, candidates, "a sent invitation does not need sending again")

	// Retrying the same address is idempotent, including on MySQL where a
	// no-op UPDATE reports zero affected rows.
	stored, err = SetVoiceTeamMemberInvite(team.Id, 1, "member@example.com")
	require.NoError(t, err)
	require.NotNil(t, stored)
	assert.Equal(t, VoiceTeamInviteSent, stored.InviteStatus)

	// A late result for another address cannot mark this one as invited.
	require.NoError(t, SetVoiceTeamMemberInviteResult(team.Id, 1, "other@example.com", VoiceTeamInviteJoined, ""))
	member, err = GetVoiceTeamMembership(team.Id, 1)
	require.NoError(t, err)
	assert.Equal(t, VoiceTeamInviteSent, member.InviteStatus)

	// Changing an address is refused because the old invitation may already
	// be in an external inbox; operator cleanup is required.
	stored, err = SetVoiceTeamMemberInvite(team.Id, 1, "other@example.com")
	assert.Error(t, err)
	assert.Nil(t, stored)

	addresses, err := ListVoiceTeamInviteAddresses(team.Id)
	require.NoError(t, err)
	require.Len(t, addresses, 1)
	require.NoError(t, MarkVoiceTeamMemberInviteRevoked(team.Id, 1, "member@example.com"))
	addresses, err = ListVoiceTeamInviteAddresses(team.Id)
	require.NoError(t, err)
	assert.Empty(t, addresses, "settled packages retain no outside workspace access")

	// Someone who never paid into the team cannot store an address.
	stored, err = SetVoiceTeamMemberInvite(team.Id, 99, "stranger@example.com")
	require.NoError(t, err)
	assert.Nil(t, stored)
}

func TestVoiceTeamWorkspaceRevocationCoversTheRenewalChain(t *testing.T) {
	useVoiceTeamDB(t, 100_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	_, err = SetVoiceTeamMemberInvite(team.Id, 1, "member@example.com")
	require.NoError(t, err)
	renewal, err := RenewVoiceTeam(1, team.Id)
	require.NoError(t, err)
	require.Equal(t, team.Id, renewal.RootTeamId)

	addresses, err := ListVoiceTeamInviteAddressesForRoot(team.Id)
	require.NoError(t, err)
	require.Len(t, addresses, 1, "the latest period must not hide an older invitation")
	assert.Equal(t, team.Id, addresses[0].TeamId)
	require.NoError(t, MarkVoiceTeamMemberInviteRevoked(addresses[0].TeamId, addresses[0].UserId, addresses[0].InviteEmail))
	addresses, err = ListVoiceTeamInviteAddressesForRoot(team.Id)
	require.NoError(t, err)
	assert.Empty(t, addresses)
}

func TestVoiceTeamRenewalResetsUsageToTheNewPurchasedTerms(t *testing.T) {
	useVoiceTeamDB(t, 100_000_000)
	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	_, err = ReserveVoiceTeamChars(1, team.Id, 100)
	require.NoError(t, err)
	var sub UserSubscription
	require.NoError(t, DB.Where("user_id = ?", 1).First(&sub).Error)
	require.NoError(t, DB.Model(&sub).Update("amount_used", 123).Error)
	require.NoError(t, DB.Model(&SubscriptionPlan{}).Where("id = ?", team.PlanId).Update("total_amount", 18_000_000).Error)

	renewal, err := RenewVoiceTeam(1, team.Id)
	require.NoError(t, err)
	require.Equal(t, VoiceTeamStatusQueued, renewal.Status)
	require.NoError(t, DB.Model(team).Update("end_time", common.GetTimestamp()-1).Error)
	_, err = ExpireEndedVoiceTeams(10)
	require.NoError(t, err)
	var activeSub UserSubscription
	require.NoError(t, DB.Where("user_id = ?", 1).Order("id DESC").First(&activeSub).Error)
	assert.EqualValues(t, 18_000_000, activeSub.AmountTotal)
	assert.Zero(t, activeSub.AmountUsed)
	require.NoError(t, DB.First(renewal, renewal.Id).Error)
	usage, err := VoiceTeamCharUsageForUser(1)
	require.NoError(t, err)
	require.NotNil(t, usage)
	assert.Zero(t, usage.CharsUsed)
	assert.Equal(t, renewal.EndTime, usage.PeriodEnd)
}

func TestVoiceTeamCancelledRenewalDoesNotSettleTheCurrentPackage(t *testing.T) {
	useVoiceTeamDB(t, 100_000_000, 100_000_000)
	team, _, err := CreateVoiceTeam(1, 2)
	require.NoError(t, err)
	_, _, err = JoinVoiceTeam(2, team.InviteCode)
	require.NoError(t, err)
	require.NoError(t, SetVoiceTeamKeyId(team.Id, "account1"))
	_, err = SetVoiceTeamMemberInvite(team.Id, 1, "member@example.com")
	require.NoError(t, err)
	renewal, err := RenewVoiceTeam(1, team.Id)
	require.NoError(t, err)
	_, err = CancelVoiceTeam(1, renewal.Id)
	require.NoError(t, err)

	unsettled, err := ListUnsettledVoiceTeams(10)
	require.NoError(t, err)
	assert.Empty(t, unsettled, "a refunded renewal must not release the current root placement")
	current, err := ActiveVoiceTeamForUser(1)
	require.NoError(t, err)
	require.NotNil(t, current)
	assert.Equal(t, team.Id, current.Id)
	assert.Equal(t, "account1", current.KeyId)
	addresses, err := ListVoiceTeamInviteAddressesForRoot(team.Id)
	require.NoError(t, err)
	assert.Len(t, addresses, 1, "the current workspace invitation remains intact")
}
