package assistant

import (
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

func TestSanitizeLogTextRemovesHostsAndSecrets(t *testing.T) {
	raw := `upstream https://api.supplier.example/v1 failed for 10.1.2.3 with key sk-abcdefghijklmnop`
	got := SanitizeLogText(raw)
	for _, forbidden := range []string{"supplier.example", "https://", "10.1.2.3", "sk-abcdefghijklmnop"} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("sanitized text still contains %q: %s", forbidden, got)
		}
	}
	if !strings.Contains(got, "[url]") || !strings.Contains(got, "[ip]") {
		t.Fatalf("expected placeholders, got %s", got)
	}
}

func TestSanitizeLogTextTruncates(t *testing.T) {
	got := SanitizeLogText(strings.Repeat("错", diagMaxLogText+50))
	if runes := []rune(got); len(runes) != diagMaxLogText+1 {
		t.Fatalf("expected %d runes, got %d", diagMaxLogText+1, len(runes))
	}
}

func TestDiagnoseKeyAccessReasons(t *testing.T) {
	now := time.Now().Unix()
	usable := map[string]string{"对话": "", "生图": ""}
	sellable := []string{"对话"}

	tests := []struct {
		name     string
		token    model.Token
		group    string
		model    string
		sellable []string
		want     string
		canCall  *bool
	}{
		{
			name:  "disabled key",
			token: model.Token{Id: 1, Status: common.TokenStatusDisabled, UnlimitedQuota: true},
			group: "对话", model: "gpt-4o", sellable: sellable, want: "key_disabled",
		},
		{
			name:  "expired by time despite enabled status",
			token: model.Token{Id: 2, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: now - 60},
			group: "对话", model: "gpt-4o", sellable: sellable, want: "key_expired",
		},
		{
			name:  "quota exhausted",
			token: model.Token{Id: 3, Status: common.TokenStatusEnabled, RemainQuota: 0, ExpiredTime: -1},
			group: "对话", model: "gpt-4o", sellable: sellable, want: "key_quota_exhausted",
		},
		{
			name: "model limits exclude",
			token: model.Token{Id: 4, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1,
				ModelLimitsEnabled: true, ModelLimits: "gpt-4o-mini"},
			group: "对话", model: "gpt-4o", sellable: sellable, want: "model_excluded_by_key_limits",
		},
		{
			name:  "site does not sell model",
			token: model.Token{Id: 5, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1},
			group: "对话", model: "unknown-model", sellable: nil, want: "model_not_offered",
		},
		{
			name:  "token group inherits user group and serves model",
			token: model.Token{Id: 6, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1},
			group: "对话", model: "gpt-4o", sellable: sellable, want: "ok", canCall: boolPtr(true),
		},
		{
			name:  "token group not serving model",
			token: model.Token{Id: 7, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1, Group: "生图"},
			group: "对话", model: "gpt-4o", sellable: sellable, want: "group_not_serving_model", canCall: boolPtr(false),
		},
		{
			name:  "token group not usable by user",
			token: model.Token{Id: 8, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1, Group: "内部"},
			group: "对话", model: "gpt-4o", sellable: append(sellable, "内部"), want: "group_not_usable_for_user", canCall: boolPtr(false),
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := diagnoseKeyAccess(test.token, test.group, usable, test.model, test.sellable)
			if got.Reason != test.want {
				t.Fatalf("reason = %q, want %q", got.Reason, test.want)
			}
			if test.canCall != nil {
				if got.CanCall == nil || *got.CanCall != *test.canCall {
					t.Fatalf("can_call = %v, want %v", got.CanCall, *test.canCall)
				}
			} else if got.CanCall != nil {
				t.Fatalf("can_call should be omitted, got %v", *got.CanCall)
			}
		})
	}
}

func TestDiagnoseKeyAccessAutoGroup(t *testing.T) {
	autoGroups, err := common.Marshal([]string{"生图"})
	if err != nil {
		t.Fatal(err)
	}
	token := model.Token{
		Id: 9, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1,
		Group: "auto", AutoGroups: string(autoGroups),
	}
	usable := map[string]string{"对话": "", "生图": ""}
	got := diagnoseKeyAccess(token, "对话", usable, "gpt-image-2", []string{"生图"})
	if got.Reason != "ok" || got.CanCall == nil || !*got.CanCall {
		t.Fatalf("auto group should reach the image group, got %+v", got)
	}
	if len(got.EffectiveGroups) != 1 || got.EffectiveGroups[0] != "生图" {
		t.Fatalf("effective groups = %v", got.EffectiveGroups)
	}
}

func boolPtr(v bool) *bool { return &v }

func TestRelayErrorHintsCoverRecurringVoiceFailures(t *testing.T) {
	cases := []struct {
		content string
		want    string
	}{
		{"status_code=400, The selected voice was not found. 该音色不在本站账号的可用列表里", "/voice-studio"},
		{"status_code=403, 该音色不可由当前账号使用，请选择自己的音色", "私有克隆"},
		{"status_code=400, speed must be between 0.5 and 2.0", "0.5 到 2.0"},
		{"status_code=400, insufficient quota, quota exceeded", "/wallet"},
		{"status_code=401, Incorrect API key provided", "API 密钥"},
		{"status_code=500, upstream error: do request failed", ""},
	}
	for _, test := range cases {
		hints := relayErrorHints(test.content)
		joined := strings.Join(hints, " ")
		if test.want == "" {
			if len(hints) != 0 {
				t.Fatalf("%q should not produce hints, got %v", test.content, hints)
			}
			continue
		}
		if !strings.Contains(joined, test.want) {
			t.Fatalf("%q hints = %v, want %q", test.content, hints, test.want)
		}
	}
}
