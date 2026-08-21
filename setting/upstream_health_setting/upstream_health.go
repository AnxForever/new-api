package upstream_health_setting

import (
	"strings"

	"github.com/QuantumNous/new-api/setting/config"
)

// UpstreamHealthSetting 配置上游面板（Done Hub 等 one-hub 系）的模型健康度同步。
// 凭证使用面板账号密码：同步任务登录后持有会话（30 天有效），会话失效自动重新
// 登录，因此只要账号密码不变，数据源就持久可用、不会过期。
type UpstreamHealthSetting struct {
	Enabled  bool   `json:"enabled"`
	BaseURL  string `json:"base_url"`
	Username string `json:"username"`
	Password string `json:"password"`
	// Group 是单分组的旧配置，仅在 Groups 为空时生效。
	Group string `json:"group"`
	// Groups 声明要同步的多个上游分组及其对外展示名，格式
	// `上游分组=展示别名`，逗号分隔，例如 `gemini=Gemini,claude=酒馆-claude`。
	// 省略 `=别名` 时展示名回退为上游分组名。公开页只输出别名，上游分组名
	// 属于供应商信息，不对访客暴露。
	Groups string `json:"groups"`
	// Window 是拉取的统计窗口，上游支持 6h 与 24h。
	Window             string  `json:"window"`
	SyncIntervalMinute float64 `json:"sync_interval_minute"`
}

// GroupBinding 是一个上游分组到对外展示名的映射。
type GroupBinding struct {
	Upstream string
	Alias    string
}

const (
	WindowSixHours       = "6h"
	WindowTwentyFourHour = "24h"
)

var upstreamHealthSetting = UpstreamHealthSetting{
	Enabled:            false,
	Window:             WindowTwentyFourHour,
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

// ResolveWindow 返回合法的统计窗口，非法或未配置时回退到 24h。
func (s *UpstreamHealthSetting) ResolveWindow() string {
	switch strings.TrimSpace(s.Window) {
	case WindowSixHours:
		return WindowSixHours
	case WindowTwentyFourHour:
		return WindowTwentyFourHour
	default:
		return WindowTwentyFourHour
	}
}

// ResolveGroups 解析要同步的分组列表，保持配置顺序（决定页面上的分组顺序）。
// Groups 为空时回退到旧的单分组配置 Group。
func (s *UpstreamHealthSetting) ResolveGroups() []GroupBinding {
	raw := strings.TrimSpace(s.Groups)
	if raw == "" {
		raw = strings.TrimSpace(s.Group)
	}
	if raw == "" {
		return nil
	}

	bindings := make([]GroupBinding, 0, 4)
	seen := make(map[string]struct{}, 4)
	for _, entry := range strings.Split(raw, ",") {
		upstream, alias, hasAlias := strings.Cut(entry, "=")
		upstream = strings.TrimSpace(upstream)
		if upstream == "" {
			continue
		}
		if _, exists := seen[upstream]; exists {
			continue
		}
		seen[upstream] = struct{}{}
		alias = strings.TrimSpace(alias)
		if !hasAlias || alias == "" {
			alias = upstream
		}
		bindings = append(bindings, GroupBinding{Upstream: upstream, Alias: alias})
	}
	return bindings
}
