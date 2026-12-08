package operation_setting

import (
	"errors"

	"github.com/QuantumNous/new-api/setting/config"
)

// VoicePackageSetting points the voice package at one subscription plan. The
// plan carries the price, the duration and the quota of a whole package; a
// team of two or three splits them evenly, together with the clone slots and
// the character count shown to buyers.
type VoicePackageSetting struct {
	PlanId     int `json:"plan_id"`
	CloneSlots int `json:"clone_slots"`
	Chars      int `json:"chars"`
	// MaxOps is the whole package's create/restore allowance for its period;
	// team members split it evenly, separate from the ordinary rolling cap.
	MaxOps int `json:"max_ops"`
	// FormHours is how long a team waits for its members before refunding.
	FormHours int `json:"form_hours"`
}

var voicePackageSetting = VoicePackageSetting{
	CloneSlots: 30,
	Chars:      120000,
	MaxOps:     30,
	FormHours:  24,
}

func (setting VoicePackageSetting) Validate() error {
	if setting.PlanId < 0 {
		return errors.New("套餐计划 ID 不能是负数")
	}
	if setting.CloneSlots < 3 || setting.CloneSlots > 30 {
		return errors.New("克隆名额必须在 3 到 30 之间")
	}
	if setting.Chars <= 0 || setting.MaxOps <= 0 {
		return errors.New("字数和每月克隆次数必须大于 0")
	}
	if setting.FormHours < 1 || setting.FormHours > 168 {
		return errors.New("拼团等待时间必须在 1 到 168 小时之间")
	}
	return nil
}

func init() {
	config.GlobalConfig.Register("voice_package_setting", &voicePackageSetting)
}

func GetVoicePackageSetting() *VoicePackageSetting {
	return &voicePackageSetting
}
