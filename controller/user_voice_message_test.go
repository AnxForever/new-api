package controller

import (
	"strings"
	"testing"
)

// Site users are mostly beginners; the voice adapter answers in developer
// English. Every user-visible voice error must end up as a sentence explaining
// what to do next, not as the adapter's original wording.
func TestUpstreamVoiceMessageIsWrittenForBeginners(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		payload string
		want    string
		notWant []string
	}{
		{
			name:    "voice not found",
			status:  400,
			payload: `{"error":{"message":"The selected voice was not found"}}`,
			want:    "音色工坊",
			notWant: []string{"voice was not found", "not found"},
		},
		{
			name:    "someone else's clone",
			status:  403,
			payload: `{"error":{"message":"you are not allowed to use this voice"}}`,
			want:    "别人克隆",
			notWant: []string{"not allowed"},
		},
		{
			name:    "speed out of range",
			status:  400,
			payload: `{"detail":"speed must be between 0.5 and 2.0"}`,
			want:    "0.5 到 2.0",
			notWant: []string{"speed must be"},
		},
		{
			name:    "upstream key problem stays internal",
			status:  401,
			payload: `{"message":"invalid api key"}`,
			want:    "语音服务暂时出错（HTTP 401）",
			notWant: []string{"invalid api key", "api key"},
		},
		{
			name:    "rate limited",
			status:  429,
			payload: `{"message":"Too Many Requests"}`,
			want:    "操作太频繁",
		},
		{
			name:    "already plain Chinese passes through",
			status:  502,
			payload: `{"message":"音色库暂时不可用"}`,
			want:    "音色库暂时不可用",
		},
		{
			name:    "empty body still names the status",
			status:  502,
			payload: ``,
			want:    "语音服务暂时出错（HTTP 502）",
		},
		{
			name:    "voice changer maintenance uses the machine code and the sentence",
			status:  503,
			payload: `{"error":"provider_under_maintenance","message":"Voice changer is temporarily unavailable.","provider":"voice_changer"}`,
			want:    "变声功能暂时不可用",
			notWant: []string{"temporarily unavailable", "provider_under_maintenance", "HTTP 503"},
		},
		{
			name:    "other maintenance switch stays generic in Chinese",
			status:  503,
			payload: `{"error":"provider_under_maintenance","message":"This feature is under maintenance."}`,
			want:    "这个语音功能暂时不可用",
			notWant: []string{"under maintenance", "provider_under_maintenance"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := upstreamVoiceMessage(tc.status, []byte(tc.payload))
			if !strings.Contains(got, tc.want) {
				t.Fatalf("message = %q, want it to contain %q", got, tc.want)
			}
			for _, forbidden := range tc.notWant {
				if strings.Contains(got, forbidden) {
					t.Fatalf("message = %q, must not contain %q", got, forbidden)
				}
			}
		})
	}
}

// The official-clone quota read fails while the provider's read side stalls.
// That message is shown to beginners as the reason they cannot clone, so it
// must say the failure is not theirs and name a route that still works.
func TestQuotaUnavailableMessageIsActionable(t *testing.T) {
	msg := officialCloneQuotaUnavailableMessage
	for _, want := range []string{"不是你操作错了", "重查名额", "语音-第三方"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("quota message = %q, want it to mention %q", msg, want)
		}
	}
}
