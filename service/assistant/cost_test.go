package assistant

import (
	"testing"

	"github.com/QuantumNous/new-api/setting/ratio_setting"
)

func TestModelRatioForOnlyReportsExplicitPricing(t *testing.T) {
	saved := ratio_setting.ModelRatio2JSONString()
	t.Cleanup(func() {
		if err := ratio_setting.UpdateModelRatioByJSONString(saved); err != nil {
			t.Fatalf("restore model ratios: %v", err)
		}
	})
	if err := ratio_setting.UpdateModelRatioByJSONString(`{"assistant-cost-test":3}`); err != nil {
		t.Fatalf("set model ratios: %v", err)
	}

	if ratio, ok := ModelRatioFor("assistant-cost-test"); !ok || ratio != 3 {
		t.Fatalf("explicit ratio = %v, %v; want 3, true", ratio, ok)
	}
	if ratio, ok := ModelRatioFor("assistant-cost-unlisted"); ok {
		t.Fatalf("unlisted model reported explicit ratio %v", ratio)
	}
}
