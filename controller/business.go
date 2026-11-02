package controller

import (
	"net/http"
	"strconv"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
)

const maxBusinessRangeSeconds = int64(366 * 24 * 60 * 60)

// GetBusinessOverview returns revenue, consumption and conversion aggregates
// for the administrator's business dashboard.
func GetBusinessOverview(c *gin.Context) {
	startTimestamp, endTimestamp, ok := parseFlowQuotaTimeRange(c)
	if !ok {
		return
	}
	if endTimestamp-startTimestamp > maxBusinessRangeSeconds {
		common.ApiErrorMsg(c, "time range cannot exceed 366 days")
		return
	}

	// tz_offset is the administrator's UTC offset in minutes (east positive),
	// so daily buckets follow their local calendar instead of the server's.
	offsetMinutes := 0
	if raw := c.Query("tz_offset"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < -14*60 || parsed > 14*60 {
			common.ApiErrorMsg(c, "invalid tz_offset")
			return
		}
		offsetMinutes = parsed
	}

	overview, err := model.GetBusinessOverview(startTimestamp, endTimestamp, offsetMinutes*60)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data":    overview,
	})
}
