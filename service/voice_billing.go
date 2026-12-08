package service

import (
	"fmt"
	"maps"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	hosttypes "github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
)

// ResolveEffectiveGroupRatio returns the billing group ratio for
// userGroup -> usingGroup along with any special group-pair ratio pointer.
func ResolveEffectiveGroupRatio(userGroup, usingGroup string) (float64, float64, bool) {
	groupRatio := ratio_setting.GetGroupRatio(usingGroup)
	specialRatio, hasSpecial := ratio_setting.GetGroupGroupRatio(userGroup, usingGroup)
	if hasSpecial {
		return specialRatio, specialRatio, true
	}
	return groupRatio, 0, false
}

// ComputeVoiceUsageQuota calculates quota for usage-metered official voice
// features (e.g. seconds of audio isolation or sound generation) using the
// configured or built-in billing expression with legacy ModelPrice fallback.
func ComputeVoiceUsageQuota(modelName, userGroup, usingGroup string, usageFacts map[string]any) (int, *billingexpr.BillingSnapshot, *common.QuotaClamp, error) {
	actualGroupRatio, _, _ := ResolveEffectiveGroupRatio(userGroup, usingGroup)
	if billing_setting.GetBillingMode(modelName) == billing_setting.BillingModeTieredExpr {
		if expr, ok := billing_setting.GetBillingExpr(modelName); ok && strings.TrimSpace(expr) != "" {
			snap := &billingexpr.BillingSnapshot{
				BillingMode:      "tiered_expr",
				ExprString:       expr,
				ExprHash:         billingexpr.ExprHashString(expr),
				GroupRatio:       actualGroupRatio,
				QuotaPerUnit:     common.QuotaPerUnit,
				ExprVersion:      1,
				TaskUsageBilling: true,
				UsageFacts:       maps.Clone(usageFacts),
			}
			res, err := billingexpr.ComputeTieredQuotaWithRequest(snap, billingexpr.TokenParams{}, billingexpr.RequestInput{
				Usage: usageFacts,
			})
			if err != nil {
				return 0, nil, nil, err
			}
			snap.EstimatedQuotaBeforeGroup = res.ActualQuotaBeforeGroup
			snap.EstimatedQuotaAfterGroup = res.ActualQuotaAfterGroup
			snap.EstimatedTier = res.MatchedTier
			snap.EstimatedBillingUnit = res.BillingUnit
			return res.ActualQuotaAfterGroup, snap, res.Clamp, nil
		}
	}
	if modelPrice, ok := ratio_setting.GetModelPrice(modelName, false); ok && modelPrice >= 0 {
		quota, clamp := common.QuotaFromFloatChecked(modelPrice * common.QuotaPerUnit * actualGroupRatio)
		return quota, nil, clamp, nil
	}
	return 0, nil, nil, fmt.Errorf("billing expression for model %s is not configured", modelName)
}

// ComputeVoiceCharQuota computes character-based quota using the same ratio/expr
// pipeline as /v1/audio/speech so ElevenLabs native endpoints match TTS pricing.
func ComputeVoiceCharQuota(modelName, userGroup, usingGroup string, charCount int) (int, *billingexpr.BillingSnapshot, *common.QuotaClamp, error) {
	if charCount <= 0 {
		return 0, nil, nil, nil
	}
	actualGroupRatio, _, _ := ResolveEffectiveGroupRatio(userGroup, usingGroup)
	if billing_setting.GetBillingMode(modelName) == billing_setting.BillingModeTieredExpr {
		if expr, ok := billing_setting.GetBillingExpr(modelName); ok && strings.TrimSpace(expr) != "" {
			params := billingexpr.TokenParams{P: float64(charCount), Len: float64(charCount)}
			snap := &billingexpr.BillingSnapshot{
				BillingMode:           "tiered_expr",
				ExprString:            expr,
				ExprHash:              billingexpr.ExprHashString(expr),
				GroupRatio:            actualGroupRatio,
				QuotaPerUnit:          common.QuotaPerUnit,
				ExprVersion:           1,
				EstimatedPromptTokens: charCount,
			}
			res, err := billingexpr.ComputeTieredQuota(snap, params)
			if err != nil {
				return 0, nil, nil, err
			}
			snap.EstimatedQuotaBeforeGroup = res.ActualQuotaBeforeGroup
			snap.EstimatedQuotaAfterGroup = res.ActualQuotaAfterGroup
			snap.EstimatedTier = res.MatchedTier
			snap.EstimatedBillingUnit = res.BillingUnit
			return res.ActualQuotaAfterGroup, snap, res.Clamp, nil
		}
	}
	if modelPrice, usePrice := ratio_setting.GetModelPrice(modelName, false); usePrice {
		quota, clamp := common.QuotaFromFloatChecked(modelPrice * common.QuotaPerUnit * actualGroupRatio)
		return quota, nil, clamp, nil
	}
	modelRatio, _, _ := ratio_setting.GetModelRatio(modelName)
	quota, clamp := calculateAudioQuota(QuotaInfo{
		InputDetails: TokenDetails{TextTokens: charCount},
		ModelName:    modelName,
		ModelRatio:   modelRatio,
		GroupRatio:   actualGroupRatio,
	})
	return quota, nil, clamp, nil
}

// NewVoiceBillingRelayInfo builds a RelayInfo initialized for PreConsumeBilling
// and SettleVoiceOperationBilling, supporting both dashboard session and token callers.
func NewVoiceBillingRelayInfo(c *gin.Context, modelName, usingGroup string, isSession bool, snap *billingexpr.BillingSnapshot, clamp *common.QuotaClamp) (*relaycommon.RelayInfo, error) {
	userId := c.GetInt("id")
	userCache, err := model.GetUserCache(userId)
	if err != nil {
		return nil, err
	}
	actualGroupRatio, specialRatio, hasSpecial := ResolveEffectiveGroupRatio(userCache.Group, usingGroup)
	modelRatio, _, _ := ratio_setting.GetModelRatio(modelName)
	info := &relaycommon.RelayInfo{
		RequestId: c.GetString(common.RequestIdKey),
		UserId:    userId,
		// ChannelId and the rest of the channel metadata live on an embedded
		// *ChannelMeta, and settling assigns info.ChannelId. Leaving it nil
		// panicked on every successful billed voice call.
		ChannelMeta:            &relaycommon.ChannelMeta{},
		TokenId:                c.GetInt("token_id"),
		TokenKey:               c.GetString("token_key"),
		TokenUnlimited:         c.GetBool("token_unlimited_quota"),
		OriginModelName:        modelName,
		UserGroup:              userCache.Group,
		UsingGroup:             usingGroup,
		IsPlayground:           isSession,
		ForcePreConsume:        true,
		SubscriptionUsageScope: common.SubscriptionUsageOfficialVoice,
		StartTime:              time.Now(),
		UserSetting:            userCache.GetSetting(),
		QuotaClamp:             clamp,
		TieredBillingSnapshot:  snap,
		PriceData: hosttypes.PriceData{
			ModelRatio: modelRatio,
			GroupRatioInfo: hosttypes.GroupRatioInfo{
				GroupRatio:        actualGroupRatio,
				GroupSpecialRatio: specialRatio,
				HasSpecialRatio:   hasSpecial,
			},
		},
	}
	info.UserQuota = userCache.Quota
	return info, nil
}

// SettleVoiceOperationBilling settles (or refunds if actualQuota == 0) the
// billing session, updates user/channel totals, and writes a consume log entry.
func SettleVoiceOperationBilling(c *gin.Context, info *relaycommon.RelayInfo, channelId int, actualQuota int, promptTokens int, clamp *common.QuotaClamp, extraContent []*common.Message) {
	if info == nil {
		return
	}
	noteQuotaClamp(info, clamp)
	if info.ChannelMeta == nil {
		// RelayInfo embeds *ChannelMeta; writing ChannelId through a nil one
		// panics. Keep a caller that built RelayInfo by hand from crashing here.
		info.ChannelMeta = &relaycommon.ChannelMeta{}
	}
	info.ChannelId = channelId
	if err := SettleBilling(c, info, actualQuota); err != nil {
		logger.LogError(c, common.LogText("error settling voice operation billing: %s", err.Error()))
	}
	if actualQuota > 0 {
		model.UpdateUserUsedQuotaAndRequestCount(info.UserId, actualQuota)
		if channelId > 0 {
			model.UpdateChannelUsedQuota(channelId, actualQuota)
		}
	}
	other := model.NewLogOther()
	other.SetPublic("request_path", c.Request.URL.Path)
	other.SetPublic("group_ratio", info.PriceData.GroupRatioInfo.GroupRatio)
	if info.PriceData.GroupRatioInfo.HasSpecialRatio {
		other.SetPublic("user_group_ratio", info.PriceData.GroupRatioInfo.GroupSpecialRatio)
	}
	if snap := info.TieredBillingSnapshot; snap != nil {
		other.SetPublic("billing_mode", "tiered_expr")
		other.SetPublic("matched_tier", snap.EstimatedTier)
		if len(snap.UsageFacts) > 0 {
			other.SetPublic("usage_facts", snap.UsageFacts)
		}
	}
	attachQuotaSaturation(c, info, other)
	tokenName := c.GetString("token_name")
	if info.IsPlayground && tokenName == "" {
		tokenName = "voice-studio"
	}
	useTimeSeconds := max(0, int(time.Now().Unix()-info.StartTime.Unix()))
	model.RecordConsumeLog(c, info.UserId, model.RecordConsumeLogParams{
		ChannelId:      channelId,
		PromptTokens:   promptTokens,
		ModelName:      info.OriginModelName,
		TokenName:      tokenName,
		Quota:          actualQuota,
		Content:        extraContent,
		TokenId:        info.TokenId,
		UseTimeSeconds: useTimeSeconds,
		Group:          info.UsingGroup,
		Other:          other,
	})
}

// ComputeVoiceCharUsage builds a dto.Usage populated for PostAudioConsumeQuota parity.
func ComputeVoiceCharUsage(charCount int) *dto.Usage {
	return &dto.Usage{
		PromptTokens: charCount,
		TotalTokens:  charCount,
	}
}

var _ = constant.ContextKeyConsumeLog
