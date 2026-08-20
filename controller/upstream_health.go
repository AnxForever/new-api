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

// GetPublicModelHealth 返回面向所有访客的模型健康度快照。
//
// 与 GetUpstreamHealth 的区别在于脱敏：上游面板地址、登录账号、同步间隔与
// 同步错误详情都属于运维信息，公开后会暴露上游供应商身份与凭据主体，
// 因此这里只返回模型维度的健康数据。
func GetPublicModelHealth(c *gin.Context) {
	snapshot, _ := service.GetUpstreamHealthSnapshot()
	cfg := upstream_health_setting.GetUpstreamHealthSetting()
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data": gin.H{
			"enabled":  cfg.Enabled,
			"snapshot": snapshot,
		},
	})
}
