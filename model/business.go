package model

import (
	"time"

	"github.com/QuantumNous/new-api/common"
)

const businessTopLimit = 8

type BusinessSummary struct {
	Revenue          float64 `json:"revenue"`
	TopupOrders      int64   `json:"topup_orders"`
	TopupQuota       int64   `json:"topup_quota"`
	ConsumedQuota    int64   `json:"consumed_quota"`
	Requests         int64   `json:"requests"`
	NewUsers         int64   `json:"new_users"`
	PayingUsers      int64   `json:"paying_users"`
	ActiveUsers      int64   `json:"active_users"`
	NewPayingUsers   int64   `json:"new_paying_users"`
	NewActiveUsers   int64   `json:"new_active_users"`
	OutstandingQuota int64   `json:"outstanding_quota"`
	AverageOrder     float64 `json:"average_order"`
}

type BusinessDaily struct {
	Date          string  `json:"date"`
	Revenue       float64 `json:"revenue"`
	TopupQuota    int64   `json:"topup_quota"`
	ConsumedQuota int64   `json:"consumed_quota"`
	Requests      int64   `json:"requests"`
	NewUsers      int64   `json:"new_users"`
}

type BusinessTopModel struct {
	ModelName string `json:"model_name"`
	Quota     int64  `json:"quota"`
	Count     int64  `json:"count"`
}

type BusinessTopUser struct {
	UserID   int    `json:"user_id"`
	Username string `json:"username"`
	Quota    int64  `json:"quota"`
	Count    int64  `json:"count"`
}

type BusinessOverview struct {
	StartTimestamp int64              `json:"start_timestamp"`
	EndTimestamp   int64              `json:"end_timestamp"`
	TimezoneOffset int                `json:"timezone_offset"`
	Summary        BusinessSummary    `json:"summary"`
	Daily          []BusinessDaily    `json:"daily"`
	TopModels      []BusinessTopModel `json:"top_models"`
	TopUsers       []BusinessTopUser  `json:"top_users"`
}

type businessQuotaRow struct {
	CreatedAt int64 `gorm:"column:created_at"`
	Quota     int64 `gorm:"column:quota"`
	Count     int64 `gorm:"column:count"`
}

type businessTopUpRow struct {
	CreatedAt int64   `gorm:"column:created_at"`
	Money     float64 `gorm:"column:money"`
	Amount    int64   `gorm:"column:amount"`
}

type businessCreatedRow struct {
	CreatedAt int64 `gorm:"column:created_at"`
}

type businessMoneySummary struct {
	Revenue     float64 `gorm:"column:revenue"`
	TopupOrders int64   `gorm:"column:topup_orders"`
	TopupQuota  int64   `gorm:"column:topup_quota"`
}

type businessConsumptionSummary struct {
	ConsumedQuota int64 `gorm:"column:consumed_quota"`
	Requests      int64 `gorm:"column:requests"`
}

// businessDayKey converts a Unix timestamp into the administrator's local
// calendar day. Both the dashboard's daily chart and its range filters use the
// same offset, so totals never drift across midnight.
func businessDayKey(timestamp int64, offsetSeconds int) string {
	return time.Unix(timestamp+int64(offsetSeconds), 0).UTC().Format("2006-01-02")
}

func businessFloorMod(value, divisor int64) int64 {
	remainder := value % divisor
	if remainder < 0 {
		remainder += divisor
	}
	return remainder
}

func businessDayKeys(start, end int64, offsetSeconds int) []string {
	const daySeconds = int64(86400)
	localStart := start + int64(offsetSeconds)
	localEnd := end + int64(offsetSeconds)
	first := localStart - businessFloorMod(localStart, daySeconds)
	last := localEnd - businessFloorMod(localEnd, daySeconds)
	keys := make([]string, 0, (last-first)/daySeconds+1)
	for day := first; day <= last; day += daySeconds {
		keys = append(keys, time.Unix(day, 0).UTC().Format("2006-01-02"))
	}
	return keys
}

// GetBusinessOverview aggregates the numbers the business dashboard needs from
// quota_data, top_ups and users. offsetSeconds is the administrator's UTC
// offset, used to bucket rows into local calendar days.
func GetBusinessOverview(start, end int64, offsetSeconds int) (*BusinessOverview, error) {
	overview := &BusinessOverview{
		StartTimestamp: start,
		EndTimestamp:   end,
		TimezoneOffset: offsetSeconds / 60,
		Daily:          make([]BusinessDaily, 0),
		TopModels:      make([]BusinessTopModel, 0),
		TopUsers:       make([]BusinessTopUser, 0),
	}

	var moneySummary businessMoneySummary
	if err := DB.Model(&TopUp{}).
		Select("COALESCE(SUM(money), 0) AS revenue, COUNT(*) AS topup_orders, COALESCE(SUM(amount), 0) AS topup_quota").
		Where("status = ? AND complete_time >= ? AND complete_time <= ?", common.TopUpStatusSuccess, start, end).
		Scan(&moneySummary).Error; err != nil {
		return nil, err
	}
	overview.Summary.Revenue = moneySummary.Revenue
	overview.Summary.TopupOrders = moneySummary.TopupOrders
	overview.Summary.TopupQuota = moneySummary.TopupQuota
	if overview.Summary.TopupOrders > 0 {
		overview.Summary.AverageOrder = overview.Summary.Revenue / float64(overview.Summary.TopupOrders)
	}

	var consumptionSummary businessConsumptionSummary
	if err := DB.Table("quota_data").
		Select("COALESCE(SUM(quota), 0) AS consumed_quota, COALESCE(SUM(count), 0) AS requests").
		Where("created_at >= ? AND created_at <= ?", start, end).
		Scan(&consumptionSummary).Error; err != nil {
		return nil, err
	}
	overview.Summary.ConsumedQuota = consumptionSummary.ConsumedQuota
	overview.Summary.Requests = consumptionSummary.Requests

	if err := DB.Model(&User{}).
		Where("created_at >= ? AND created_at <= ?", start, end).
		Count(&overview.Summary.NewUsers).Error; err != nil {
		return nil, err
	}

	if err := DB.Model(&TopUp{}).
		Where("status = ? AND complete_time >= ? AND complete_time <= ?", common.TopUpStatusSuccess, start, end).
		Distinct("user_id").
		Count(&overview.Summary.PayingUsers).Error; err != nil {
		return nil, err
	}

	if err := DB.Table("quota_data").
		Where("created_at >= ? AND created_at <= ?", start, end).
		Distinct("user_id").
		Count(&overview.Summary.ActiveUsers).Error; err != nil {
		return nil, err
	}

	// Cohort metrics: among users who registered inside the range, how many
	// have already paid or called. This is the conversion the dashboard shows.
	if err := DB.Table("top_ups").
		Joins("JOIN users ON users.id = top_ups.user_id AND users.deleted_at IS NULL").
		Where("top_ups.status = ? AND top_ups.complete_time >= ? AND top_ups.complete_time <= ? AND users.created_at >= ? AND users.created_at <= ?",
			common.TopUpStatusSuccess, start, end, start, end).
		Distinct("top_ups.user_id").
		Count(&overview.Summary.NewPayingUsers).Error; err != nil {
		return nil, err
	}

	if err := DB.Table("quota_data").
		Joins("JOIN users ON users.id = quota_data.user_id AND users.deleted_at IS NULL").
		Where("quota_data.created_at >= ? AND quota_data.created_at <= ? AND users.created_at >= ? AND users.created_at <= ?",
			start, end, start, end).
		Distinct("quota_data.user_id").
		Count(&overview.Summary.NewActiveUsers).Error; err != nil {
		return nil, err
	}

	if err := DB.Model(&User{}).
		Select("COALESCE(SUM(quota), 0) AS outstanding_quota").
		Scan(&overview.Summary.OutstandingQuota).Error; err != nil {
		return nil, err
	}

	days := businessDayKeys(start, end, offsetSeconds)
	dailyByDay := make(map[string]*BusinessDaily, len(days))
	for _, key := range days {
		dailyByDay[key] = &BusinessDaily{Date: key}
	}

	var quotaRows []businessQuotaRow
	if err := DB.Table("quota_data").
		Select("created_at, COALESCE(SUM(quota), 0) AS quota, COALESCE(SUM(count), 0) AS count").
		Where("created_at >= ? AND created_at <= ?", start, end).
		Group("created_at").
		Find(&quotaRows).Error; err != nil {
		return nil, err
	}
	for _, row := range quotaRows {
		if day, ok := dailyByDay[businessDayKey(row.CreatedAt, offsetSeconds)]; ok {
			day.ConsumedQuota += row.Quota
			day.Requests += row.Count
		}
	}

	var topUpRows []businessTopUpRow
	if err := DB.Model(&TopUp{}).
		Select("complete_time AS created_at, money, amount").
		Where("status = ? AND complete_time >= ? AND complete_time <= ?", common.TopUpStatusSuccess, start, end).
		Find(&topUpRows).Error; err != nil {
		return nil, err
	}
	for _, row := range topUpRows {
		if day, ok := dailyByDay[businessDayKey(row.CreatedAt, offsetSeconds)]; ok {
			day.Revenue += row.Money
			day.TopupQuota += row.Amount
		}
	}

	var createdRows []businessCreatedRow
	if err := DB.Model(&User{}).
		Select("created_at").
		Where("created_at >= ? AND created_at <= ?", start, end).
		Find(&createdRows).Error; err != nil {
		return nil, err
	}
	for _, row := range createdRows {
		if day, ok := dailyByDay[businessDayKey(row.CreatedAt, offsetSeconds)]; ok {
			day.NewUsers++
		}
	}

	for _, key := range days {
		overview.Daily = append(overview.Daily, *dailyByDay[key])
	}

	if err := DB.Table("quota_data").
		Select("model_name, COALESCE(SUM(quota), 0) AS quota, COALESCE(SUM(count), 0) AS count").
		Where("created_at >= ? AND created_at <= ?", start, end).
		Group("model_name").
		Order("quota DESC").
		Limit(businessTopLimit).
		Find(&overview.TopModels).Error; err != nil {
		return nil, err
	}

	if err := DB.Table("quota_data").
		Select("user_id, username, COALESCE(SUM(quota), 0) AS quota, COALESCE(SUM(count), 0) AS count").
		Where("created_at >= ? AND created_at <= ?", start, end).
		Group("user_id, username").
		Order("quota DESC").
		Limit(businessTopLimit).
		Find(&overview.TopUsers).Error; err != nil {
		return nil, err
	}

	return overview, nil
}
