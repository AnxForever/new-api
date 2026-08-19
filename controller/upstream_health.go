package controller

import (
	"net/http"

	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/upstream_health_setting"

	"github.com/gin-gonic/gin"
)

// GetUpstreamHealth 返回上游面板模型健康度的最新快照与同步状态（管理端）。
func GetUpstreamHealth(c *gin.Context) {
	snapshot, lastErr := service.GetUpstreamHealthSnapshot()
	cfg := upstream_health_setting.GetUpstreamHealthSetting()
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data": gin.H{
			"enabled":              cfg.Enabled,
			"base_url":             cfg.BaseURL,
			"group":                cfg.Group,
			"username":             cfg.Username,
			"sync_interval_minute": cfg.SyncIntervalMinute,
			"last_error":           lastErr,
			"snapshot":             snapshot,
		},
	})
}
