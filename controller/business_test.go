package controller

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

type businessResponse struct {
	Success bool                   `json:"success"`
	Message string                 `json:"message"`
	Data    model.BusinessOverview `json:"data"`
}

func setupBusinessControllerDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.TopUp{}, &model.QuotaData{}))
	require.NoError(t, db.Create(&model.User{
		Username:  "business-controller-user",
		AffCode:   "business-controller-aff",
		Quota:     2000,
		CreatedAt: 1200,
	}).Error)
	require.NoError(t, db.Create(&model.TopUp{
		UserId:       1,
		Amount:       500000,
		Money:        10,
		TradeNo:      "business-controller-trade",
		CompleteTime: 1500,
		Status:       common.TopUpStatusSuccess,
	}).Error)
	require.NoError(t, db.Create(&model.QuotaData{
		UserID:    1,
		Username:  "business-controller-user",
		ModelName: "tts-1",
		CreatedAt: 1600,
		Quota:     500000,
		Count:     5,
	}).Error)
	return db
}

func performBusinessRequest(t *testing.T, target string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodGet, target, nil)
	GetBusinessOverview(context)
	return recorder
}

func TestGetBusinessOverviewReturnsAggregates(t *testing.T) {
	setupBusinessControllerDB(t)

	recorder := performBusinessRequest(t, "/api/data/business?start_timestamp=1000&end_timestamp=2000&tz_offset=480")
	require.Equal(t, http.StatusOK, recorder.Code)
	var payload businessResponse
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &payload))
	require.True(t, payload.Success, payload.Message)

	assert.InDelta(t, 10, payload.Data.Summary.Revenue, 0.001)
	assert.Equal(t, int64(1), payload.Data.Summary.TopupOrders)
	assert.Equal(t, int64(500000), payload.Data.Summary.ConsumedQuota)
	assert.Equal(t, int64(1), payload.Data.Summary.NewUsers)
	assert.Equal(t, int64(1), payload.Data.Summary.NewPayingUsers)
	assert.Equal(t, 480, payload.Data.TimezoneOffset)
	require.NotEmpty(t, payload.Data.TopModels)
	assert.Equal(t, "tts-1", payload.Data.TopModels[0].ModelName)
}

func TestGetBusinessOverviewRejectsInvalidTimezone(t *testing.T) {
	setupBusinessControllerDB(t)

	recorder := performBusinessRequest(t, "/api/data/business?start_timestamp=1000&end_timestamp=2000&tz_offset=900")
	var payload businessResponse
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &payload))
	assert.False(t, payload.Success)
}

func TestGetBusinessOverviewRejectsOverlongRange(t *testing.T) {
	setupBusinessControllerDB(t)

	recorder := performBusinessRequest(t, "/api/data/business?start_timestamp=1000&end_timestamp=40000000")
	var payload businessResponse
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &payload))
	assert.False(t, payload.Success)
}
