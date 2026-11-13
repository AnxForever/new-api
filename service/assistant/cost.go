package assistant

import "github.com/QuantumNous/new-api/setting/ratio_setting"

// ModelRatioFor returns the site's per-token ratio when the model has an
// explicit entry in the model-ratio option. Models without an entry are priced
// by the relay's default ratio, but that default is not the operator's cost
// decision, so MaxModelRatio must not use it. Otherwise every mapped or
// internal assistant model (for example "support-bot") would be blocked.
func ModelRatioFor(modelName string) (float64, bool) {
	name := ratio_setting.FormatMatchingModelName(modelName)
	ratio, ok := ratio_setting.GetModelRatioCopy()[name]
	if !ok || ratio <= 0 {
		return 0, false
	}
	return ratio, true
}
