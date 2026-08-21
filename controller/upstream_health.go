package controller

import (
	"net/http"

	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/upstream_health_setting"

	"github.com/gin-gonic/gin"
)

// GetUpstreamHealth 返回上游面板模型健康度的最新快照与同步状态（管理端）。
func GetUpstreamHealth(c *gin.Context) {
	snapshots, lastErr := service.GetUpstreamHealthSnapshots()
	cfg := upstream_health_setting.GetUpstreamHealthSetting()
	var first service.UpstreamHealthSnapshot
	if len(snapshots) > 0 {
		first = snapshots[0]
	}
	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data": gin.H{
			"enabled":              cfg.Enabled,
			"base_url":             cfg.BaseURL,
			"group":                cfg.Group,
			"groups":               cfg.Groups,
			"window":               cfg.ResolveWindow(),
			"username":             cfg.Username,
			"sync_interval_minute": cfg.SyncIntervalMinute,
			"last_error":           lastErr,
			"snapshot":             first,
			"snapshots":            snapshots,
		},
	})
}

// publicModelHealthGroup 是公开页的分组视图。
//
// 刻意不带上游分组名：分组命名本身就泄露供应商的渠道结构，公开页只认
// upstream_health_setting.groups 里配置的展示别名。
type publicModelHealthGroup struct {
	Name     string                `json:"name"`
	Window   string                `json:"window"`
	SyncedAt int64                 `json:"synced_at"`
	Models   []service.ModelHealth `json:"models"`
}

// GetPublicModelHealth 返回面向所有访客的模型健康度快照。
//
// 与 GetUpstreamHealth 的区别在于脱敏：上游面板地址、登录账号、上游分组名、
// 同步间隔与同步错误详情都属于运维信息，公开后会暴露上游供应商身份与凭据主体，
// 因此这里只返回模型维度的健康数据。
func GetPublicModelHealth(c *gin.Context) {
	snapshots, _ := service.GetUpstreamHealthSnapshots()
	cfg := upstream_health_setting.GetUpstreamHealthSetting()

	groups := make([]publicModelHealthGroup, 0, len(snapshots))
	for _, snapshot := range snapshots {
		name := snapshot.Alias
		if name == "" {
			name = snapshot.Group
		}
		groups = append(groups, publicModelHealthGroup{
			Name:     name,
			Window:   snapshot.Window,
			SyncedAt: snapshot.SyncedAt,
			Models:   snapshot.Models,
		})
	}

	c.JSON(http.StatusOK, gin.H{
		"success": true,
		"message": "",
		"data": gin.H{
			"enabled": cfg.Enabled,
			"window":  cfg.ResolveWindow(),
			"groups":  groups,
		},
	})
}
