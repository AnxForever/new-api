package model

import (
	"database/sql"
	"sort"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
)

// usableUserGroup 返回一个确实可用的用户分组：优先站点默认分组，其次 default，
// 最后按名称排序取第一个。分组必须存在于 GroupRatio；不在倍率表里的分组没有
// 计费倍率，也不会有渠道能力。没有任何已配置分组时返回空串，由调用方回退。
func usableUserGroup(groups map[string]float64) string {
	if configured := strings.TrimSpace(operation_setting.GetDefaultUserGroup()); configured != "" {
		if _, ok := groups[configured]; ok {
			return configured
		}
	}
	if _, ok := groups["default"]; ok {
		return "default"
	}
	names := make([]string, 0, len(groups))
	for name := range groups {
		names = append(names, name)
	}
	sort.Strings(names)
	if len(names) == 0 {
		return ""
	}
	return names[0]
}

// RepairInvalidUserGroups 把停在无效分组里的用户迁回可用分组。
//
// 一个分组只要出现在 GroupRatio，或仍被任一启用渠道提供，就视为可用；两者都不
// 满足的分组无法路由到任何渠道。迁移目标是可用用户分组（优先站点默认分组）。
// 函数幂等，返回被迁移的用户数。
func RepairInvalidUserGroups() (int64, error) {
	groups := ratio_setting.GetGroupRatioCopy()
	if len(groups) == 0 {
		return 0, nil
	}
	target := usableUserGroup(groups)
	if target == "" {
		return 0, nil
	}
	if configured := strings.TrimSpace(operation_setting.GetDefaultUserGroup()); configured != "" {
		if _, ok := groups[configured]; !ok {
			common.SysError("默认用户分组 " + configured + " 不在 GroupRatio 中，新用户与无效分组用户将回退到 " + target)
		}
	}

	var stored []sql.NullString
	if err := DB.Model(&User{}).Distinct(commonGroupCol).Pluck(commonGroupCol, &stored).Error; err != nil {
		return 0, err
	}
	invalid := make([]string, 0, len(stored))
	for _, raw := range stored {
		group := strings.TrimSpace(raw.String)
		if _, ok := groups[group]; ok {
			continue
		}
		if group != "" && len(GetGroupEnabledModels(group)) > 0 {
			// 仍被渠道提供，只是没有倍率；保持原样，避免破坏可用配置。
			continue
		}
		invalid = append(invalid, raw.String)
	}
	if len(invalid) == 0 {
		return 0, nil
	}
	result := DB.Model(&User{}).Where(commonGroupCol+" IN ?", invalid).Update("group", target)
	if result.Error != nil {
		return 0, result.Error
	}
	return result.RowsAffected, nil
}
