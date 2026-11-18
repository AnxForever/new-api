package service

import (
	"context"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"

	"github.com/bytedance/gopkg/util/gopool"
)

const (
	// membershipUpgradeTickInterval only bounds how long a newly qualifying
	// user waits for the discount; the sweep itself is a single indexed UPDATE.
	membershipUpgradeTickInterval = 5 * time.Minute
	// membershipUpgradeYuan is the cumulative spend that unlocks the member
	// discount, in 元. used_quota is stored in quota, so it is converted with
	// QuotaPerUnit at run time (¥1 = 500,000 quota by default).
	membershipUpgradeYuan = 10
	// membershipTargetGroup carries the voice 9折 rate through
	// GroupGroupRatio (会员 -> 语音-官方 = 0.405 at the 0.45 base rate).
	membershipTargetGroup = "会员"
)

// membershipSourceGroups are the storefront groups a paying user can be moved
// out of. Anything else (对话, legacy Gemini groups, already-upgraded 会员) is
// left alone so an internal or group-pinned token never loses its channel.
var membershipSourceGroups = []string{"语音-官方", "语音-第三方"}

var (
	membershipUpgradeOnce    sync.Once
	membershipUpgradeRunning atomic.Bool
)

// StartMembershipUpgradeTask promotes users whose cumulative spend reached the
// member threshold. The discount lives entirely in the settings table
// (GroupGroupRatio), so this task only rewrites users.group.
func StartMembershipUpgradeTask() {
	membershipUpgradeOnce.Do(func() {
		if !common.IsMasterNode {
			return
		}
		if os.Getenv("MEMBER_UPGRADE_DISABLED") == "1" {
			logger.LogInfo(context.Background(), common.LogText("membership upgrade task disabled by MEMBER_UPGRADE_DISABLED"))
			return
		}
		gopool.Go(func() {
			logger.LogInfo(context.Background(), common.LogText("membership upgrade task started: tick=%s", membershipUpgradeTickInterval))
			ticker := time.NewTicker(membershipUpgradeTickInterval)
			defer ticker.Stop()

			runMembershipUpgradeOnce()
			for range ticker.C {
				runMembershipUpgradeOnce()
			}
		})
	})
}

func runMembershipUpgradeOnce() {
	if !membershipUpgradeRunning.CompareAndSwap(false, true) {
		return
	}
	defer membershipUpgradeRunning.Store(false)

	threshold := membershipUpgradeThreshold()
	upgraded, err := model.UpgradeUsersToGroup(membershipSourceGroups, membershipTargetGroup, threshold)
	if err != nil {
		logger.LogWarn(context.Background(), common.LogText("membership upgrade task failed: %v", err))
		return
	}
	if upgraded > 0 {
		logger.LogInfo(context.Background(), common.LogText("membership upgrade: %d user(s) reached ¥%d spend, moved to %s", upgraded, membershipUpgradeYuan, membershipTargetGroup))
	}
}

// membershipUpgradeThreshold converts the 元 threshold into quota. An explicit
// MEMBER_UPGRADE_USED_QUOTA overrides it for sites that price in other units.
func membershipUpgradeThreshold() int {
	if raw := os.Getenv("MEMBER_UPGRADE_USED_QUOTA"); raw != "" {
		if value, err := strconv.Atoi(raw); err == nil && value > 0 {
			return value
		}
		logger.LogWarn(context.Background(), common.LogText("ignoring invalid MEMBER_UPGRADE_USED_QUOTA=%q", raw))
	}
	return int(membershipUpgradeYuan * common.QuotaPerUnit)
}
