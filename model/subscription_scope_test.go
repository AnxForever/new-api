package model

import (
	"math"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestVoiceTeamSubscriptionRejectsGenericAdminMutations(t *testing.T) {
	useVoiceTeamDB(t, 1000)
	now := common.GetTimestamp()
	sub := &UserSubscription{
		UserId:      1,
		PlanId:      voiceTeamTestPlanId,
		AmountTotal: 1000,
		AmountUsed:  100,
		StartTime:   now - 60,
		EndTime:     now + 3600,
		Status:      "active",
		Source:      VoiceTeamSubscription,
	}
	require.NoError(t, DB.Create(sub).Error)

	_, err := AdminInvalidateUserSubscription(sub.Id)
	require.Error(t, err)
	_, err = AdminDeleteUserSubscription(sub.Id)
	require.Error(t, err)
	_, err = AdminResetUserSubscriptionsByPlan(1, voiceTeamTestPlanId, true)
	require.Error(t, err)
	result, err := AdminResetPlanSubscriptions(voiceTeamTestPlanId, true)
	require.NoError(t, err)
	assert.Zero(t, result.ResetCount)

	var unchanged UserSubscription
	require.NoError(t, DB.First(&unchanged, sub.Id).Error)
	assert.Equal(t, "active", unchanged.Status)
	assert.EqualValues(t, 100, unchanged.AmountUsed)
}

func TestSubscriptionUsageScopeIsolation(t *testing.T) {
	useVoiceTeamDB(t, 1000, 1000, 1000, 1000)
	require.NoError(t, DB.AutoMigrate(&SubscriptionPreConsumeRecord{}))
	now := common.GetTimestamp()
	planId := voiceTeamTestPlanId

	createSubscription := func(userId int, source string, endTime int64, allowOverflow bool) *UserSubscription {
		t.Helper()
		sub := &UserSubscription{
			UserId:              userId,
			PlanId:              planId,
			AmountTotal:         1000,
			StartTime:           now - 60,
			EndTime:             endTime,
			Status:              "active",
			Source:              source,
			AllowWalletOverflow: allowOverflow,
		}
		require.NoError(t, DB.Create(sub).Error)
		return sub
	}

	voiceOnly := createSubscription(1, VoiceTeamSubscription, now+3600, false)
	ordinary := createSubscription(2, "order", now+7200, true)
	voiceMixed := createSubscription(2, VoiceTeamSubscription, now+3600, false)
	ordinaryOnly := createSubscription(3, "order", now+3600, true)
	legacy := createSubscription(4, "", now+3600, true)
	require.NoError(t, DB.Model(legacy).Update("source", nil).Error)

	hasGeneral, err := HasActiveUserSubscription(1, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	assert.False(t, hasGeneral)
	hasOfficial, err := HasActiveUserSubscription(1, common.SubscriptionUsageOfficialVoice)
	require.NoError(t, err)
	assert.True(t, hasOfficial)
	hasMixed, err := HasActiveUserSubscription(2, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	assert.True(t, hasMixed)

	allowGeneral, err := UserActiveSubscriptionsAllowWalletOverflow(1, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	assert.True(t, allowGeneral)
	allowOfficial, err := UserActiveSubscriptionsAllowWalletOverflow(1, common.SubscriptionUsageOfficialVoice)
	require.NoError(t, err)
	assert.False(t, allowOfficial)

	_, err = PreConsumeUserSubscription("general-voice-only", 1, "gpt-4o", 0, 100, common.SubscriptionUsageGeneral)
	require.Error(t, err)
	_, err = PreConsumeUserSubscription("unknown-scope", 1, "eleven-v4", 0, 100, common.SubscriptionUsageScope("untrusted"))
	require.Error(t, err)
	legacyResult, err := PreConsumeUserSubscription("legacy-source", 4, "gpt-4o", 0, 100, "")
	require.NoError(t, err)
	assert.Equal(t, legacy.Id, legacyResult.UserSubscriptionId)

	officialResult, err := PreConsumeUserSubscription("official-voice-only", 1, "eleven-v4", 0, 100, common.SubscriptionUsageOfficialVoice)
	require.NoError(t, err)
	assert.Equal(t, voiceOnly.Id, officialResult.UserSubscriptionId)
	_, err = PreConsumeUserSubscription("official-voice-only", 1, "eleven-v4", 0, 200, common.SubscriptionUsageOfficialVoice)
	require.Error(t, err, "a retry with a different reservation amount must not undercharge")
	_, err = PreConsumeUserSubscription("official-voice-only", 2, "eleven-v4", 0, 100, common.SubscriptionUsageOfficialVoice)
	require.Error(t, err, "another user cannot reuse the same reservation")

	_, err = PreConsumeUserSubscription("official-voice-only", 1, "gpt-4o", 0, 100, common.SubscriptionUsageGeneral)
	require.Error(t, err, "a voice-team-funded request must not replay as general usage")
	require.NoError(t, RefundSubscriptionPreConsume("official-voice-only"))
	var voiceOnlyAfterRefund UserSubscription
	require.NoError(t, DB.First(&voiceOnlyAfterRefund, voiceOnly.Id).Error)
	assert.Zero(t, voiceOnlyAfterRefund.AmountUsed)

	generalResult, err := PreConsumeUserSubscription("general-mixed", 2, "gpt-4o", 0, 100, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	assert.Equal(t, ordinary.Id, generalResult.UserSubscriptionId)
	var ordinaryAfter UserSubscription
	require.NoError(t, DB.First(&ordinaryAfter, ordinary.Id).Error)
	assert.EqualValues(t, 100, ordinaryAfter.AmountUsed)
	var voiceMixedAfter UserSubscription
	require.NoError(t, DB.First(&voiceMixedAfter, voiceMixed.Id).Error)
	assert.Zero(t, voiceMixedAfter.AmountUsed)

	_, err = PreConsumeUserSubscription("ordinary-replay", 3, "gpt-4o", 0, 100, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	replayed, err := PreConsumeUserSubscription("ordinary-replay", 3, "eleven-v4", 0, 100, common.SubscriptionUsageOfficialVoice)
	require.NoError(t, err)
	assert.Equal(t, ordinaryOnly.Id, replayed.UserSubscriptionId)
	var ordinaryOnlyAfter UserSubscription
	require.NoError(t, DB.First(&ordinaryOnlyAfter, ordinaryOnly.Id).Error)
	assert.EqualValues(t, 100, ordinaryOnlyAfter.AmountUsed)
}

func TestSubscriptionPreConsumeRejectsOverflow(t *testing.T) {
	useVoiceTeamDB(t, 1000)
	now := common.GetTimestamp()
	sub := UserSubscription{
		UserId: 1, PlanId: voiceTeamTestPlanId, AmountUsed: math.MaxInt64 - 1,
		StartTime: now - 60, EndTime: now + 3600, Status: "active", Source: "order",
	}
	require.NoError(t, DB.Create(&sub).Error)
	_, err := PreConsumeUserSubscription("overflow", 1, "", 0, 2, common.SubscriptionUsageGeneral)
	require.Error(t, err)
	require.NoError(t, DB.First(&sub, sub.Id).Error)
	assert.EqualValues(t, math.MaxInt64-1, sub.AmountUsed)
	reserved, err := HasSubscriptionPreConsume("overflow")
	require.NoError(t, err)
	assert.False(t, reserved)
}

func TestSubscriptionRefundRollsBackWithItsIdempotencyRecord(t *testing.T) {
	useVoiceTeamDB(t, 1000)
	require.NoError(t, DB.AutoMigrate(&SubscriptionPreConsumeRecord{}))
	now := common.GetTimestamp()
	sub := &UserSubscription{
		UserId: 1, PlanId: voiceTeamTestPlanId, Source: VoiceTeamSubscription,
		Status: "active", StartTime: now - 60, EndTime: now + 3600, AmountTotal: 1000,
	}
	require.NoError(t, DB.Create(sub).Error)
	_, err := PreConsumeUserSubscription("refund-atomicity", 1, "eleven-v4", 0, 100, common.SubscriptionUsageOfficialVoice)
	require.NoError(t, err)
	const callback = "test:fail_subscription_refund_record"
	require.NoError(t, DB.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*SubscriptionPreConsumeRecord); ok {
			tx.AddError(assert.AnError)
		}
	}))
	t.Cleanup(func() { DB.Callback().Update().Remove(callback) })
	require.Error(t, RefundSubscriptionPreConsume("refund-atomicity"))
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.EqualValues(t, 100, sub.AmountUsed, "failed refund must not commit quota separately")
	var record SubscriptionPreConsumeRecord
	require.NoError(t, DB.Where("request_id = ?", "refund-atomicity").First(&record).Error)
	assert.Equal(t, "consumed", record.Status)
	require.NoError(t, DB.Callback().Update().Remove(callback))
	require.NoError(t, RefundSubscriptionPreConsume("refund-atomicity"))
	require.NoError(t, RefundSubscriptionPreConsume("refund-atomicity"))
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.Zero(t, sub.AmountUsed)
}

func TestSubscriptionConcurrentReservationReplaysWithoutDoubleCharge(t *testing.T) {
	useVoiceTeamDB(t, 1000)
	if common.UsingMainDatabase(common.DatabaseTypeSQLite) {
		t.Skip("two committed transactions require the MySQL/PostgreSQL fixture")
	}
	now := common.GetTimestamp()
	sub := &UserSubscription{
		UserId: 1, PlanId: voiceTeamTestPlanId, Source: VoiceTeamSubscription,
		Status: "active", StartTime: now - 60, EndTime: now + 3600, AmountTotal: 1000,
	}
	require.NoError(t, DB.Create(sub).Error)
	const requestID = "interleaved-reservation"
	const callback = "test:interleave_subscription_reservation"
	interleaved := false
	require.NoError(t, DB.Callback().Query().After("gorm:query").Register(callback, func(query *gorm.DB) {
		if _, ok := query.Statement.Dest.(*SubscriptionPreConsumeRecord); !ok || interleaved || query.RowsAffected != 0 {
			return
		}
		interleaved = true
		// Commit a competing reservation after the caller's initial lookup but
		// before it locks the subscription. No goroutine or timing assumption.
		_, err := PreConsumeUserSubscription(requestID, 1, "eleven-v4", 0, 100, common.SubscriptionUsageOfficialVoice)
		if err != nil {
			query.AddError(err)
		}
	}))
	t.Cleanup(func() { DB.Callback().Query().Remove(callback) })
	result, err := PreConsumeUserSubscription(requestID, 1, "eleven-v4", 0, 100, common.SubscriptionUsageOfficialVoice)
	require.NoError(t, err)
	require.True(t, interleaved)
	assert.EqualValues(t, 100, result.PreConsumed)
	assert.Equal(t, sub.Id, result.UserSubscriptionId)
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.EqualValues(t, 100, sub.AmountUsed)
	var count int64
	require.NoError(t, DB.Model(&SubscriptionPreConsumeRecord{}).Where("request_id = ?", requestID).Count(&count).Error)
	assert.EqualValues(t, 1, count)
}

func TestSubscriptionPeriodBoundaryFencesReplayRefundAndSettlement(t *testing.T) {
	useVoiceTeamDB(t, 1000)
	plan, err := VoicePackagePlan()
	require.NoError(t, err)
	plan.QuotaResetPeriod = SubscriptionResetDaily
	require.NoError(t, DB.Save(plan).Error)
	InvalidateSubscriptionPlanCache(plan.Id)
	now := common.GetTimestamp()
	sub := &UserSubscription{
		UserId: 1, PlanId: plan.Id, Source: "order", Status: "active",
		AmountTotal: 1000, StartTime: now - 2*86400 - 100,
		LastResetTime: now - 2*86400 - 100, NextResetTime: now + 100, EndTime: now + 3600,
	}
	require.NoError(t, DB.Create(sub).Error)
	_, err = PreConsumeUserSubscription("old-period", 1, "gpt-4o", 0, 100, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	require.NoError(t, DB.Model(sub).Update("next_reset_time", now-1).Error)
	require.NoError(t, maybeResetUserSubscriptionWithPlanTx(DB, sub, plan, now+10))
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.Zero(t, sub.AmountUsed)

	_, err = PreConsumeUserSubscription("new-period", 1, "gpt-4o", 0, 40, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	_, err = PreConsumeUserSubscription("old-period", 1, "gpt-4o", 0, 100, common.SubscriptionUsageGeneral)
	assert.ErrorContains(t, err, "period changed")
	assert.ErrorIs(t, PostConsumeUserSubscriptionDeltaForRequest("old-period", 100), ErrSubscriptionPeriodMismatch)
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.EqualValues(t, 40, sub.AmountUsed, "old settlement cannot charge the reset period")
	require.NoError(t, RefundSubscriptionPreConsume("old-period"))
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.EqualValues(t, 40, sub.AmountUsed, "an old refund cannot debit the reset period")
}

func TestAdminResetWithoutScheduleAdvanceRotatesQuotaEpoch(t *testing.T) {
	useVoiceTeamDB(t, 1000)
	plan, err := VoicePackagePlan()
	require.NoError(t, err)
	now := common.GetTimestamp()
	sub := &UserSubscription{
		UserId: 1, PlanId: plan.Id, Source: "order", Status: "active", AmountTotal: 1000,
		StartTime: now - 60, EndTime: now + 3600, NextResetTime: now + 3600,
	}
	require.NoError(t, DB.Create(sub).Error)
	epochBefore := sub.QuotaEpoch
	_, err = PreConsumeUserSubscription("before-admin-reset", 1, "gpt-4o", 0, 100, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	_, err = AdminResetUserSubscriptionsByPlan(1, plan.Id, false)
	require.NoError(t, err)
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.Equal(t, epochBefore+1, sub.QuotaEpoch)
	assert.Zero(t, sub.AmountUsed)
	_, err = PreConsumeUserSubscription("after-admin-reset", 1, "gpt-4o", 0, 40, common.SubscriptionUsageGeneral)
	require.NoError(t, err)
	require.NoError(t, RefundSubscriptionPreConsume("before-admin-reset"))
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.EqualValues(t, 40, sub.AmountUsed)
}

func TestLegacySubscriptionReservationIsReconciledWithoutTouchingCurrentUsage(t *testing.T) {
	useVoiceTeamDB(t, 1000)
	now := common.GetTimestamp()
	sub := &UserSubscription{
		UserId: 1, PlanId: voiceTeamTestPlanId, Source: "order", Status: "active", AmountTotal: 1000,
		AmountUsed: 40, QuotaEpoch: 1, StartTime: now - 60, EndTime: now + 3600,
	}
	require.NoError(t, DB.Create(sub).Error)
	record := &SubscriptionPreConsumeRecord{
		RequestId: "legacy-reservation", UserId: 1, UserSubscriptionId: sub.Id,
		PreConsumed: 100, Status: "consumed", PeriodEpoch: -1,
	}
	require.NoError(t, DB.Create(record).Error)
	assert.ErrorIs(t, PostConsumeUserSubscriptionDeltaForRequest(record.RequestId, 100), ErrSubscriptionPeriodMismatch)
	require.NoError(t, RefundSubscriptionPreConsume(record.RequestId))
	require.NoError(t, DB.First(sub, sub.Id).Error)
	assert.EqualValues(t, 40, sub.AmountUsed)
	require.NoError(t, DB.First(record, record.Id).Error)
	assert.Equal(t, "refunded", record.Status)
}
