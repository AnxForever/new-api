package ratio_setting

import (
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/QuantumNous/new-api/types"
)

// groupBillingAliasMap maps a customer-facing group to a per-group override of
// the model name used for price lookup. It keeps one public model name while
// letting the same model bill differently in different groups.
var groupBillingAliasMap = types.NewRWMap[string, map[string]string]()

type GroupBillingAliasSetting struct {
	Aliases *types.RWMap[string, map[string]string] `json:"aliases"`
}

var groupBillingAliasSetting = GroupBillingAliasSetting{Aliases: groupBillingAliasMap}

func init() {
	config.GlobalConfig.Register("group_billing_alias", &groupBillingAliasSetting)
}

// GetGroupBillingAliasCopy returns group -> model -> internal billing model.
func GetGroupBillingAliasCopy() map[string]map[string]string {
	return groupBillingAliasMap.ReadAll()
}

// GetGroupBillingAlias returns the internal pricing identity for model inside
// group. An empty result means the model keeps its own name.
func GetGroupBillingAlias(group, model string) (string, bool) {
	aliases, ok := groupBillingAliasMap.Get(group)
	if !ok {
		return "", false
	}
	alias, ok := aliases[model]
	if !ok || alias == "" {
		return "", false
	}
	return alias, true
}
