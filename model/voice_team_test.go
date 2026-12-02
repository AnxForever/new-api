package model

import (
	"fmt"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const voiceTeamTestPlanId = 9101

// useVoiceTeamDB sets up a ¥69 package plan worth 9,000,000 quota and users
// with the given balances (user ids start at 1).
func useVoiceTeamDB(t *testing.T, balances ...int) {
	t.Helper()
	useOfficialCloneDB(t)
	require.NoError(t, DB.AutoMigrate(&SubscriptionPlan{}, &UserSubscription{}, &VoiceTeam{}, &VoiceTeamMember{}, &SystemTask{}))
	for _, table := range []any{&SubscriptionPlan{}, &UserSubscription{}, &VoiceTeam{}, &VoiceTeamMember{}} {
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
	setting.CloneSlots = 24
	setting.MaxOps = 30
	setting.FormHours = 24
	common.QuotaPerUnit = 500000
	t.Cleanup(func() {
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
		{1, 69, 34_500_000, 24},
		{2, 34.5, 17_250_000, 12},
		{3, 23, 11_500_000, 8},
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
	assert.Equal(t, VoiceTeamStatusActive, team.Status)
	assert.Equal(t, []VoiceTeamCharge{{UserId: 3, Quota: 11_500_000}}, charges)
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
		assert.Equal(t, 8, OfficialCloneLimitForUser(userId))
		assert.EqualValues(t, 30, OfficialCloneMaxOpsForUser(userId))
	}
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
	assert.Equal(t, VoiceTeamStatusActive, team.Status)
	assert.Equal(t, 1, team.Size)
	assert.Equal(t, []VoiceTeamCharge{{UserId: 1, Quota: 17_250_000}}, charges)
	assert.Equal(t, 40_000_000-34_500_000, voiceTeamUserQuota(t, 1), "the leader pays the full price in total")
	assert.Equal(t, 24, OfficialCloneLimitForUser(1))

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
		{UserId: 2, VoiceId: "outsider-old", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 30*day},
	} {
		require.NoError(t, DB.Create(voice).Error)
	}

	team, _, err := CreateVoiceTeam(1, 1)
	require.NoError(t, err)

	// While the package runs, idle clones of its members are not stowed.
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
