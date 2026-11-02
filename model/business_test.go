package model

import (
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func useBusinessTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&TopUp{}, &QuotaData{}))
	require.NoError(t, db.Where("1 = 1").Delete(&TopUp{}).Error)
	require.NoError(t, db.Where("1 = 1").Delete(&QuotaData{}).Error)
	return db
}

func TestBusinessOverviewAggregatesRevenueConsumptionAndCohort(t *testing.T) {
	db := useBusinessTestDB(t)

	loc := time.FixedZone("CST", 8*3600)
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, loc).Unix()
	end := time.Date(2026, 11, 3, 23, 59, 59, 0, loc).Unix()
	offset := 8 * 3600

	older := &User{Username: "business-older", AffCode: "business-older-aff", Quota: 500, CreatedAt: start - 3600}
	first := &User{Username: "business-first", AffCode: "business-first-aff", Quota: 7000, CreatedAt: start + 3600}
	second := &User{Username: "business-second", AffCode: "business-second-aff", Quota: 3000, CreatedAt: start + 2*86400 + 3600}
	require.NoError(t, db.Create(older).Error)
	require.NoError(t, db.Create(first).Error)
	require.NoError(t, db.Create(second).Error)

	topUps := []TopUp{
		{UserId: first.Id, Amount: 500000, Money: 10, TradeNo: "business-first-trade", CompleteTime: start + 7200, Status: common.TopUpStatusSuccess},
		{UserId: second.Id, Amount: 1500000, Money: 30, TradeNo: "business-second-trade", CompleteTime: start + 2*86400 + 7200, Status: common.TopUpStatusSuccess},
		{UserId: older.Id, Amount: 900000, Money: 99, TradeNo: "business-older-trade", CompleteTime: start + 3600, Status: common.TopUpStatusFailed},
	}
	require.NoError(t, db.Create(&topUps).Error)

	quotaRows := []QuotaData{
		{UserID: first.Id, Username: first.Username, ModelName: "tts-1", CreatedAt: start + 3600, Quota: 500000, Count: 5},
		{UserID: second.Id, Username: second.Username, ModelName: "eleven-v4", CreatedAt: start + 2*86400 + 3600, Quota: 1000000, Count: 2},
		// Previous local day, outside the requested window.
		{UserID: older.Id, Username: older.Username, ModelName: "tts-1", CreatedAt: start - 3600, Quota: 400000, Count: 4},
	}
	require.NoError(t, db.Create(&quotaRows).Error)

	overview, err := GetBusinessOverview(start, end, offset)
	require.NoError(t, err)

	assert.Equal(t, int64(40), int64(overview.Summary.Revenue))
	assert.Equal(t, int64(2), overview.Summary.TopupOrders)
	assert.Equal(t, int64(2000000), overview.Summary.TopupQuota)
	assert.InDelta(t, 20, overview.Summary.AverageOrder, 0.001)
	assert.Equal(t, int64(1500000), overview.Summary.ConsumedQuota)
	assert.Equal(t, int64(7), overview.Summary.Requests)
	assert.Equal(t, int64(2), overview.Summary.NewUsers)
	assert.Equal(t, int64(2), overview.Summary.PayingUsers)
	assert.Equal(t, int64(2), overview.Summary.ActiveUsers)
	assert.Equal(t, int64(2), overview.Summary.NewPayingUsers)
	assert.Equal(t, int64(2), overview.Summary.NewActiveUsers)
	assert.Equal(t, int64(10500), overview.Summary.OutstandingQuota)
	assert.Equal(t, 480, overview.TimezoneOffset)

	require.Len(t, overview.Daily, 3)
	assert.Equal(t, "2026-11-01", overview.Daily[0].Date)
	assert.InDelta(t, 10, overview.Daily[0].Revenue, 0.001)
	assert.Equal(t, int64(500000), overview.Daily[0].ConsumedQuota)
	assert.Equal(t, int64(5), overview.Daily[0].Requests)
	assert.Equal(t, int64(1), overview.Daily[0].NewUsers)
	assert.Equal(t, "2026-11-02", overview.Daily[1].Date)
	assert.Zero(t, overview.Daily[1].Revenue)
	assert.Zero(t, overview.Daily[1].NewUsers)
	assert.Equal(t, "2026-11-03", overview.Daily[2].Date)
	assert.InDelta(t, 30, overview.Daily[2].Revenue, 0.001)
	assert.Equal(t, int64(1000000), overview.Daily[2].ConsumedQuota)
	assert.Equal(t, int64(1), overview.Daily[2].NewUsers)

	require.Len(t, overview.TopModels, 2)
	assert.Equal(t, "eleven-v4", overview.TopModels[0].ModelName)
	assert.Equal(t, int64(1000000), overview.TopModels[0].Quota)
	assert.Equal(t, int64(2), overview.TopModels[0].Count)
	assert.Equal(t, "tts-1", overview.TopModels[1].ModelName)

	require.Len(t, overview.TopUsers, 2)
	assert.Equal(t, second.Id, overview.TopUsers[0].UserID)
	assert.Equal(t, second.Username, overview.TopUsers[0].Username)
	assert.Equal(t, int64(1000000), overview.TopUsers[0].Quota)
}

func TestBusinessDayKeysFollowTimezoneOffset(t *testing.T) {
	// 2026-10-31 20:00 UTC is 2026-11-01 04:00 in UTC+8.
	timestamp := time.Date(2026, 10, 31, 20, 0, 0, 0, time.UTC).Unix()
	assert.Equal(t, "2026-10-31", businessDayKey(timestamp, 0))
	assert.Equal(t, "2026-11-01", businessDayKey(timestamp, 8*3600))

	keys := businessDayKeys(timestamp, timestamp+24*3600, 8*3600)
	assert.Equal(t, []string{"2026-11-01", "2026-11-02"}, keys)
}
