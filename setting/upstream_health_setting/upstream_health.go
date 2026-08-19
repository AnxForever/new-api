package upstream_health_setting

import (
	"github.com/QuantumNous/new-api/setting/config"
)

// UpstreamHealthSetting 配置上游面板（Done Hub 等 one-hub 系）的模型健康度同步。
// 凭证使用面板账号密码：同步任务登录后持有会话（30 天有效），会话失效自动重新
// 登录，因此只要账号密码不变，数据源就持久可用、不会过期。
type UpstreamHealthSetting struct {
	Enabled            bool    `json:"enabled"`
	BaseURL            string  `json:"base_url"`
	Username           string  `json:"username"`
	Password           string  `json:"password"`
	Group              string  `json:"group"`
	SyncIntervalMinute float64 `json:"sync_interval_minute"`
}

var upstreamHealthSetting = UpstreamHealthSetting{
	Enabled:            false,
	SyncIntervalMinute: 30,
}

func init() {
	config.GlobalConfig.Register("upstream_health_setting", &upstreamHealthSetting)
}

func GetUpstreamHealthSetting() *UpstreamHealthSetting {
	if upstreamHealthSetting.SyncIntervalMinute <= 0 {
		upstreamHealthSetting.SyncIntervalMinute = 30
	}
	return &upstreamHealthSetting
}
