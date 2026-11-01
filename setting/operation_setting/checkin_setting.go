package operation_setting

import (
	"errors"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/config"
)

// CheckinSetting 签到功能配置
type CheckinSetting struct {
	Enabled  bool `json:"enabled"`   // 是否启用签到功能
	MinQuota int  `json:"min_quota"` // 签到最小额度奖励
	MaxQuota int  `json:"max_quota"` // 签到最大额度奖励
}

// 默认配置
var checkinSetting = CheckinSetting{
	Enabled:  true,
	MinQuota: 2500, // 默认固定奖励 2500 (0.005 USD)，可由管理员调整
	MaxQuota: 2500,
}

// Validate rejects enabled ranges that cannot safely produce a wallet credit.
func (setting CheckinSetting) Validate() error {
	if setting.Enabled && (setting.MinQuota <= 0 || setting.MaxQuota < setting.MinQuota || setting.MaxQuota >= common.MaxQuota) {
		return errors.New("签到奖励必须满足 0 < 最小额度 <= 最大额度 < 2147483647")
	}
	return nil
}

func init() {
	// 注册到全局配置管理器
	config.GlobalConfig.Register("checkin_setting", &checkinSetting)
}

// GetCheckinSetting 获取签到配置
func GetCheckinSetting() *CheckinSetting {
	return &checkinSetting
}

// IsCheckinEnabled 是否启用签到功能
func IsCheckinEnabled() bool {
	return checkinSetting.Enabled
}

// GetCheckinQuotaRange 获取签到额度范围
func GetCheckinQuotaRange() (min, max int) {
	return checkinSetting.MinQuota, checkinSetting.MaxQuota
}
