package controller

import (
	"math"
	"os"
	"sort"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/gin-gonic/gin"
)

var vibiVoiceJobModels = map[string]string{
	"tts":      "vibi-tts-async",
	"dialogue": "vibi-dialogue",
	"stt":      "vibi-stt",
	"changer":  "vibi-voice-changer",
	"dubbing":  "vibi-dubbing",
}

func isVibiVoiceJobModel(name string) bool {
	for _, candidate := range vibiVoiceJobModels {
		if name == candidate {
			return true
		}
	}
	return false
}

// GetUserVoiceCapabilities describes configured, account-accessible products.
// Monetary prices remain in the existing pricing API; upstream credit ratios
// are not presented as customer prices.
func GetUserVoiceCapabilities(c *gin.Context) {
	names, err := userEnabledModelNames(c)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	audioNames, err := model.GetAudioOnlyModelNames()
	if err != nil {
		common.ApiErrorMsg(c, "Unable to load speech model capabilities")
		return
	}
	sort.Strings(names)
	enabled := make(map[string]bool, len(names))
	models := make([]gin.H, 0)
	for _, name := range names {
		enabled[name] = true
		if isVibiVoiceJobModel(name) {
			continue
		}
		if _, tagged := audioNames[name]; !tagged && !model.IsAudioOnlyModel(name, "") {
			continue
		}
		provider := ""
		switch {
		case strings.HasPrefix(name, "speech-"):
			provider = "minimax"
		case name == "capcut":
			provider = "capcut"
		case strings.HasPrefix(name, "eleven-") || name == "tts-1" || name == "tts-1-hd" || name == "gpt-4o-mini-tts":
			provider = "elevenlabs"
		}
		if provider != "" {
			upstreamID := name
			if provider == "elevenlabs" {
				switch name {
				case "tts-1", "gpt-4o-mini-tts":
					upstreamID = "eleven-v4-turbo"
				case "tts-1-hd":
					upstreamID = "eleven-v4"
				}
				upstreamID = strings.NewReplacer("-", "_", ".", "_").Replace(upstreamID)
			}
			models = append(models, gin.H{"id": name, "upstream_id": upstreamID, "provider": provider, "purpose": "tts"})
		}
	}
	sttBudgetRate, _ := strconv.ParseFloat(strings.TrimSpace(os.Getenv("VIBI_STT_CREDITS_PER_SECOND")), 64)
	sttBudgetReady := sttBudgetRate > 0 && sttBudgetRate <= 1000 && !math.IsInf(sttBudgetRate, 0) && !math.IsNaN(sttBudgetRate)
	// A task the caller cannot use is either one the site does not offer at
	// all or one their token group leaves out; the page gives different
	// advice for the two, so tell them apart.
	offered := make(map[string]bool)
	for _, name := range model.GetEnabledModels() {
		offered[name] = true
	}
	actions := make([]gin.H, 0, len(vibiVoiceJobModels))
	for _, kind := range []string{"tts", "dialogue", "stt", "changer", "dubbing"} {
		name := vibiVoiceJobModels[kind]
		available := enabled[name]
		reason := ""
		if !available && offered[name] {
			reason = "group_unavailable"
		} else if !available {
			reason = "model_unavailable"
		} else if expr, _, configured := billing_setting.ResolveTaskBillingExpr("vibi", name, name); !configured || strings.TrimSpace(expr) == "" {
			available, reason = false, "pricing_not_configured"
		} else if kind == "stt" && !sttBudgetReady {
			available, reason = false, "preflight_budget_not_configured"
		}
		action := gin.H{"kind": kind, "model": name, "available": available, "can_retry": kind != "stt", "can_delete": true}
		if reason != "" {
			action["reason"] = reason
		}
		actions = append(actions, action)
	}
	common.ApiSuccess(c, gin.H{
		"models": models, "actions": actions,
		"limits":      gin.H{"upload_bytes": 64 << 20, "changer_bytes": 50 << 20, "changer_seconds": 300, "media_seconds": 9000},
		"pricing_url": "/api/pricing", "quota_per_unit": common.QuotaPerUnit,
	})
}
