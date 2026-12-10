package model

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	"github.com/shopspring/decimal"
	"gorm.io/gorm"
)

// A voice package is one paid period of a dedicated official account. It is
// bought alone or shared by two or three people, who split the price, the
// plan quota and the clone slots evenly. A team is one such purchase: every
// member pays a share from the wallet, and once the team is full each of them
// gets a subscription cut from the package plan. A team that does not fill up
// in time is refunded to the wallet.
const (
	VoiceTeamStatusForming      = "forming"
	VoiceTeamStatusProvisioning = "provisioning"
	VoiceTeamStatusQueued       = "queued"
	VoiceTeamStatusActive       = "active"
	VoiceTeamStatusExpired      = "expired"
	VoiceTeamStatusRefunded     = "refunded"

	VoiceTeamMaxSize       = 3
	VoiceTeamSubscription  = "voice_team"
	voiceTeamInviteLength  = 10
	voiceTeamPlacementName = "team-%d"
)

type VoiceTeam struct {
	Id             int     `json:"id"`
	PlanId         int     `json:"plan_id" gorm:"index;not null"`
	Size           int     `json:"size" gorm:"not null"`
	LeaderId       int     `json:"leader_id" gorm:"index;not null"`
	InviteCode     string  `json:"invite_code" gorm:"type:varchar(16);uniqueIndex;not null"`
	Status         string  `json:"status" gorm:"type:varchar(16);index;not null"`
	ShareQuota     int     `json:"share_quota" gorm:"not null;default:0"`
	ShareMoney     float64 `json:"share_money" gorm:"type:decimal(10,6);not null;default:0"`
	ContractJSON   string  `json:"-" gorm:"type:text"`
	PreviousTeamId int     `json:"previous_team_id" gorm:"not null;default:0;index"`
	RootTeamId     int     `json:"root_team_id" gorm:"not null;default:0"`
	ClaimUntil     int64   `json:"-" gorm:"bigint;not null;default:0"`
	ClaimToken     string  `json:"-" gorm:"type:varchar(64);not null;default:''"`
	// CharsLimit freezes the package's character allowance when it is bought,
	// so later changes to the sale settings cannot change a paid entitlement.
	CharsLimit int `json:"chars_limit" gorm:"not null;default:0"`
	// CloneSlots and MaxOps freeze the other package allowances at purchase.
	CloneSlots int `json:"clone_slots" gorm:"not null;default:0"`
	MaxOps     int `json:"max_ops" gorm:"not null;default:0"`
	// KeyId is the official account bound to the team, 8 hex characters of the
	// adapter's key id; empty until a dedicated account is claimed. Package
	// speech and clone operations fail closed while it is empty.
	KeyId        string `json:"key_id" gorm:"type:varchar(16);default:''"`
	FormDeadline int64  `json:"form_deadline" gorm:"bigint;index"`
	StartTime    int64  `json:"start_time" gorm:"bigint"`
	EndTime      int64  `json:"end_time" gorm:"bigint;index"`
	// SettledAt is set once an ended team's account went back to the pool
	// and its extra clones were stowed; until then the task retries.
	SettledAt int64 `json:"settled_at" gorm:"bigint;not null;default:0;index"`
	CreatedAt int64 `json:"created_at" gorm:"bigint"`
	UpdatedAt int64 `json:"updated_at" gorm:"bigint"`
}

func (VoiceTeam) TableName() string {
	return "voice_teams"
}

func (t *VoiceTeam) BeforeCreate(tx *gorm.DB) error {
	now := common.GetTimestamp()
	t.CreatedAt = now
	t.UpdatedAt = now
	return nil
}

func (t *VoiceTeam) BeforeUpdate(tx *gorm.DB) error {
	t.UpdatedAt = common.GetTimestamp()
	return nil
}

// PlacementName is how the voice adapter knows the team: its accounts carry
// this name, and the team's new clones are placed on them first.
func (t *VoiceTeam) PlacementName() string {
	id := t.RootTeamId
	if id == 0 {
		id = t.Id
	}
	return fmt.Sprintf(voiceTeamPlacementName, id)
}

type VoiceTeamContract struct {
	Plan      SubscriptionPlan `json:"plan"`
	FullQuota int              `json:"full_quota"`
}

type VoiceTeamPurchaseConfirmation struct {
	ShareQuota   int
	QuoteVersion string
}

func VoiceTeamQuoteVersion(plan *SubscriptionPlan, size int) (string, error) {
	return voiceTeamQuoteVersion(plan, size, *operation_setting.GetVoicePackageSetting(), common.QuotaPerUnit)
}

func voiceTeamQuoteVersion(plan *SubscriptionPlan, size int, settings operation_setting.VoicePackageSetting, quotaPerUnit float64) (string, error) {
	data, err := common.Marshal(struct {
		Plan         *SubscriptionPlan
		Size         int
		Chars        int
		CloneSlots   int
		MaxOps       int
		FormHours    int
		QuotaPerUnit float64
	}{plan, size, settings.Chars, settings.CloneSlots, settings.MaxOps, settings.FormHours, quotaPerUnit})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(data)), nil
}

func (t *VoiceTeam) PurchaseContract(plan *SubscriptionPlan) (*VoiceTeamContract, error) {
	if t.ContractJSON != "" {
		var contract VoiceTeamContract
		if err := common.UnmarshalJsonStr(t.ContractJSON, &contract); err != nil {
			return nil, err
		}
		if contract.FullQuota <= 0 || contract.Plan.Id != t.PlanId {
			return nil, errors.New("invalid voice package purchase contract")
		}
		return &contract, nil
	}
	if plan == nil {
		var err error
		plan, err = getSubscriptionPlanByIdTx(DB, t.PlanId)
		if err != nil {
			return nil, err
		}
	}
	legacy := *plan
	if t.ShareMoney > 0 {
		legacy.PriceAmount = t.ShareMoney * float64(t.Size)
	}
	if t.Size < 1 || t.Size > VoiceTeamMaxSize || t.ShareQuota <= 0 || t.ShareQuota > common.MaxWalletQuota/t.Size {
		return nil, errors.New("invalid legacy voice package purchase amount")
	}
	fullQuota := t.ShareQuota * t.Size
	return &VoiceTeamContract{Plan: legacy, FullQuota: fullQuota}, nil
}

// BackfillVoiceTeamContracts freezes the only surviving terms of historical
// purchases. Active periods retain their recorded subscription amounts and dates.
func BackfillVoiceTeamContracts(limit int) error {
	var teams []VoiceTeam
	if err := DB.Where("contract_json IS NULL OR contract_json = ''").Order("id ASC").Limit(limit).Find(&teams).Error; err != nil {
		return err
	}
	for _, target := range teams {
		if err := DB.Transaction(func(tx *gorm.DB) error {
			plan, err := lockVoiceTeamPlanTx(tx, target.PlanId)
			if err != nil {
				return err
			}
			var team VoiceTeam
			if err := lockForUpdate(tx).First(&team, target.Id).Error; err != nil {
				return err
			}
			if team.ContractJSON != "" {
				return nil
			}
			contract, err := team.PurchaseContract(plan)
			if err != nil {
				return err
			}
			if team.StartTime > 0 && team.EndTime > team.StartTime {
				contract.Plan.DurationUnit = SubscriptionDurationCustom
				contract.Plan.CustomSeconds = team.EndTime - team.StartTime
				var sub UserSubscription
				err := tx.Model(&UserSubscription{}).Joins("JOIN voice_team_members ON voice_team_members.user_subscription_id = user_subscriptions.id").
					Where("voice_team_members.team_id = ?", team.Id).Order("user_subscriptions.id ASC").First(&sub).Error
				if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
					return err
				}
				if err == nil {
					contract.Plan.TotalAmount = sub.AmountTotal * int64(team.Size)
					contract.Plan.AllowWalletOverflow = &sub.AllowWalletOverflow
				}
			}
			encoded, err := common.Marshal(contract)
			if err != nil {
				return err
			}
			return tx.Model(&team).Updates(map[string]any{"contract_json": string(encoded)}).Error
		}); err != nil {
			return err
		}
	}
	return nil
}

func snapshotVoiceTeamContract(team *VoiceTeam, plan *SubscriptionPlan) error {
	_, fullQuota, err := VoiceTeamShare(plan, 1)
	if err != nil {
		return err
	}
	encoded, err := common.Marshal(VoiceTeamContract{Plan: *plan, FullQuota: fullQuota})
	if err != nil {
		return err
	}
	team.ContractJSON = string(encoded)
	return nil
}

// CharsPerMember returns the frozen share for a paid team. The settings
// fallback only backfills teams created before the snapshot existed.
func (t *VoiceTeam) CharsPerMember() int {
	if t.Size < 1 {
		return 0
	}
	if t.CharsLimit > 0 {
		return t.CharsLimit / t.Size
	}
	return VoiceTeamCharsPerMember(t.Size)
}

// CloneSlotsPerMember and MaxOpsPerMember use the purchase-time snapshot. The
// settings fallback only backfills teams created before these snapshots existed.
func (t *VoiceTeam) CloneSlotsPerMember() int {
	if t.Size < 1 {
		return 0
	}
	if t.CloneSlots > 0 {
		return t.CloneSlots / t.Size
	}
	return VoiceTeamSlots(t.Size)
}

func (t *VoiceTeam) MaxOpsPerMember() int64 {
	if t.Size < 1 {
		return 0
	}
	if t.MaxOps > 0 {
		return int64(t.MaxOps / t.Size)
	}
	return int64(operation_setting.GetVoicePackageSetting().MaxOps / t.Size)
}

type VoiceTeamMember struct {
	Id                 int   `json:"id"`
	TeamId             int   `json:"team_id" gorm:"not null;uniqueIndex:idx_voice_team_member,priority:1"`
	UserId             int   `json:"user_id" gorm:"not null;index;uniqueIndex:idx_voice_team_member,priority:2"`
	UserSubscriptionId int   `json:"user_subscription_id" gorm:"not null;default:0"`
	CharsLimit         int   `json:"chars_limit" gorm:"not null;default:0"`
	PaidQuota          int   `json:"paid_quota" gorm:"not null;default:0"`
	JoinedAt           int64 `json:"joined_at" gorm:"bigint"`
	RefundedAt         int64 `json:"refunded_at" gorm:"bigint;not null;default:0"`
	// InviteEmail is the member's own ElevenLabs address. It is only ever
	// returned to that member; the rest of the team sees the seat, not the
	// address. InviteStatus is empty until an address is offered, then one of
	// waiting / sent / joined / failed.
	InviteEmail  string `json:"-" gorm:"type:varchar(254);default:''"`
	InviteStatus string `json:"-" gorm:"type:varchar(16);default:''"`
	InviteSentAt int64  `json:"-" gorm:"bigint;not null;default:0"`
	InviteError  string `json:"-" gorm:"type:varchar(255);default:''"`
}

func (VoiceTeamMember) TableName() string {
	return "voice_team_members"
}

// VoiceTeamCharge describes a committed wallet movement to the caller. Durable
// VoiceWalletEvent rows, rather than the caller, own its cache/log projection.
type VoiceTeamCharge struct {
	UserId int
	Quota  int
	Refund bool
}

// VoicePackagePlan returns the plan the voice package sells, or an error the
// buyer can read when the package is switched off.
func VoicePackagePlan() (*SubscriptionPlan, error) {
	return voicePackagePlanTx(DB, operation_setting.GetVoicePackageSetting().PlanId)
}

func voicePackagePlanTx(tx *gorm.DB, planId int) (*SubscriptionPlan, error) {
	if planId <= 0 {
		return nil, common.NewMessage("Voice packages are not on sale yet")
	}
	plan, err := getSubscriptionPlanByIdTx(tx, planId)
	if err != nil {
		return nil, common.NewMessage("Voice packages are not on sale yet")
	}
	if err := validateVoicePackagePlan(plan); err != nil {
		return nil, err
	}
	return plan, nil
}

// lockVoiceTeamPlanTx is the first lock taken by every voice-team wallet
// transaction. Serializing operations per package plan keeps the lock order
// plan -> team -> user consistent across create, join, upgrade and refund.
func lockVoiceTeamPlanTx(tx *gorm.DB, planId int) (*SubscriptionPlan, error) {
	if planId <= 0 {
		return nil, common.NewMessage("Voice packages are not on sale yet")
	}
	var plan SubscriptionPlan
	if err := lockForUpdate(tx).Where("id = ?", planId).First(&plan).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, common.NewMessage("Voice packages are not on sale yet")
		}
		return nil, err
	}
	plan.NormalizeDefaults()
	return &plan, nil
}

func lockVoicePackagePlanTx(tx *gorm.DB, planId int) (*SubscriptionPlan, error) {
	plan, err := lockVoiceTeamPlanTx(tx, planId)
	if err != nil {
		return nil, err
	}
	if err := validateVoicePackagePlan(plan); err != nil {
		return nil, err
	}
	return plan, nil
}

func validateVoicePackagePlan(plan *SubscriptionPlan) error {
	if plan == nil || !plan.Enabled || plan.PriceAmount <= 0 || plan.TotalAmount <= 0 {
		return common.NewMessage("Voice packages are not on sale yet")
	}
	if plan.AllowBalancePay != nil && !*plan.AllowBalancePay {
		return common.NewMessage("Voice packages are not on sale yet")
	}
	return nil
}

// VoiceTeamShare is one member's part of a package price: the amount shown
// and the wallet quota charged. Rounding goes up, so the shares never add up
// to less than the plan price.
func VoiceTeamShare(plan *SubscriptionPlan, size int) (float64, int, error) {
	return voiceTeamShare(plan, size, common.QuotaPerUnit)
}

func voiceTeamShare(plan *SubscriptionPlan, size int, quotaPerUnit float64) (float64, int, error) {
	if size < 1 || size > VoiceTeamMaxSize {
		return 0, 0, common.NewMessage("A team has one to three people")
	}
	if quotaPerUnit <= 0 {
		return 0, 0, common.NewMessage("Quota unit is misconfigured")
	}
	share := decimal.NewFromFloat(plan.PriceAmount).Div(decimal.NewFromInt(int64(size)))
	quota, err := common.WalletQuotaFromDecimalStrict(share.Mul(decimal.NewFromFloat(quotaPerUnit)).Ceil())
	if err != nil {
		return 0, 0, err
	}
	money, _ := share.Round(2).Float64()
	return money, quota, nil
}

// VoiceTeamSlots is the number of official clones each member of a team of
// this size may keep.
func VoiceTeamSlots(size int) int {
	if size < 1 {
		return 0
	}
	return operation_setting.GetVoicePackageSetting().CloneSlots / size
}

func deductVoiceTeamShareTx(tx *gorm.DB, userId int, quota int) error {
	if quota <= 0 || quota > common.MaxWalletQuota {
		return errors.New("invalid voice package wallet charge")
	}
	var user User
	if err := lockForUpdate(tx).Where("id = ?", userId).First(&user).Error; err != nil {
		return err
	}
	if user.Quota < quota {
		return common.NewMessage("Insufficient balance")
	}
	return tx.Model(&User{}).Where("id = ?", userId).
		Update("quota", gorm.Expr("quota - ?", quota)).Error
}

// chargeVoiceTeamBuyerTx charges a user who takes a seat in a new or open
// team. A user holds one package at a time, so the entitlements never have to
// choose between two teams. The user's row is locked before the check, which
// serializes two purchases by the same user.
func chargeVoiceTeamBuyerTx(tx *gorm.DB, userId int, quota int) error {
	var user User
	if err := lockForUpdate(tx).Select("id").Where("id = ?", userId).First(&user).Error; err != nil {
		return err
	}
	var member VoiceTeamMember
	err := lockForUpdate(tx).Model(&VoiceTeamMember{}).Select("voice_team_members.id").
		Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
		Where("voice_team_members.user_id = ? AND voice_team_members.refunded_at = 0 AND voice_teams.status IN ?",
			userId, []string{VoiceTeamStatusForming, VoiceTeamStatusProvisioning, VoiceTeamStatusQueued, VoiceTeamStatusActive}).
		Limit(1).Find(&member).Error
	if err != nil {
		return err
	}
	if member.Id > 0 {
		return common.NewMessage("You already have a voice package or an open team")
	}
	return deductVoiceTeamShareTx(tx, userId, quota)
}

// CreateVoiceTeam opens a team of the given size and charges the leader's
// share. A team of one is formed right away.
func CreateVoiceTeam(userId int, size int, confirmation ...VoiceTeamPurchaseConfirmation) (*VoiceTeam, []VoiceTeamCharge, error) {
	if userId <= 0 {
		return nil, nil, errors.New("invalid user id")
	}
	settings := *operation_setting.GetVoicePackageSetting()
	quotaPerUnit := common.QuotaPerUnit
	var team *VoiceTeam
	var charges []VoiceTeamCharge
	err := DB.Transaction(func(tx *gorm.DB) error {
		plan, err := lockVoicePackagePlanTx(tx, settings.PlanId)
		if err != nil {
			return err
		}
		money, quota, err := voiceTeamShare(plan, size, quotaPerUnit)
		if err != nil {
			return err
		}
		if len(confirmation) > 0 {
			version, err := voiceTeamQuoteVersion(plan, size, settings, quotaPerUnit)
			if err != nil {
				return err
			}
			if confirmation[0].ShareQuota != quota || (confirmation[0].QuoteVersion != "" && confirmation[0].QuoteVersion != version) {
				return common.NewMessage("The package price changed. Review the updated price and try again")
			}
		}
		if err := chargeVoiceTeamBuyerTx(tx, userId, quota); err != nil {
			return err
		}
		code, err := common.GenerateRandomCharsKey(voiceTeamInviteLength)
		if err != nil {
			return err
		}
		now := common.GetTimestamp()
		team = &VoiceTeam{
			PlanId:       plan.Id,
			Size:         size,
			LeaderId:     userId,
			InviteCode:   code,
			Status:       VoiceTeamStatusForming,
			ShareQuota:   quota,
			ShareMoney:   money,
			CharsLimit:   settings.Chars,
			CloneSlots:   settings.CloneSlots,
			MaxOps:       settings.MaxOps,
			FormDeadline: now + int64(settings.FormHours)*3600,
		}
		if err := snapshotVoiceTeamContract(team, plan); err != nil {
			return err
		}
		if err := tx.Create(team).Error; err != nil {
			return err
		}
		member := VoiceTeamMember{TeamId: team.Id, UserId: userId, PaidQuota: quota, JoinedAt: now}
		if err := tx.Create(&member).Error; err != nil {
			return err
		}
		if err := enqueueVoiceWalletEventTx(tx, team, &member, "debit", -int64(quota)); err != nil {
			return err
		}
		charges = append(charges, VoiceTeamCharge{UserId: userId, Quota: quota})
		if size == 1 {
			return formVoiceTeamTx(tx, team, plan)
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	return team, charges, nil
}

// JoinVoiceTeam adds a paying member to an open team and forms the team when
// the last seat is taken.
func JoinVoiceTeam(userId int, inviteCode string) (*VoiceTeam, []VoiceTeamCharge, error) {
	inviteCode = strings.TrimSpace(inviteCode)
	if userId <= 0 || inviteCode == "" {
		return nil, nil, common.NewMessage("This invite link is not valid")
	}
	// Locate the team before opening the transaction so MySQL's first
	// consistent read cannot predate the plan and team locks.
	var target VoiceTeam
	if err := DB.Select("id", "plan_id").Where("invite_code = ?", inviteCode).First(&target).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil, common.NewMessage("This invite link is not valid")
		}
		return nil, nil, err
	}
	var team VoiceTeam
	var charges []VoiceTeamCharge
	err := DB.Transaction(func(tx *gorm.DB) error {
		plan, err := lockVoiceTeamPlanTx(tx, target.PlanId)
		if err != nil {
			return err
		}
		if err := lockForUpdate(tx).Where("id = ? AND plan_id = ?", target.Id, target.PlanId).First(&team).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return common.NewMessage("This invite link is not valid")
			}
			return err
		}
		if team.Status != VoiceTeamStatusForming || team.FormDeadline <= common.GetTimestamp() {
			return common.NewMessage("This team is no longer taking members")
		}
		var members []VoiceTeamMember
		if err := tx.Where("team_id = ? AND refunded_at = 0", team.Id).Find(&members).Error; err != nil {
			return err
		}
		for _, member := range members {
			if member.UserId == userId {
				return common.NewMessage("You are already in this team")
			}
		}
		if len(members) >= team.Size {
			return common.NewMessage("This team is already full")
		}
		if team.PreviousTeamId > 0 {
			if err := chargeVoiceTeamRenewalMemberTx(tx, &team, userId); err != nil {
				return err
			}
		} else if err := chargeVoiceTeamBuyerTx(tx, userId, team.ShareQuota); err != nil {
			return err
		}
		member := VoiceTeamMember{TeamId: team.Id, UserId: userId, PaidQuota: team.ShareQuota, JoinedAt: common.GetTimestamp()}
		if err := tx.Create(&member).Error; err != nil {
			return err
		}
		if err := enqueueVoiceWalletEventTx(tx, &team, &member, "debit", -int64(team.ShareQuota)); err != nil {
			return err
		}
		charges = append(charges, VoiceTeamCharge{UserId: userId, Quota: team.ShareQuota})
		if len(members)+1 < team.Size {
			return nil
		}
		return formVoiceTeamTx(tx, &team, plan)
	})
	if err != nil {
		return nil, nil, err
	}
	return &team, charges, nil
}

// formVoiceTeamTx starts the package: every paid member gets a subscription
// holding an even share of the plan quota, all with the same start and end.
func formVoiceTeamTx(tx *gorm.DB, team *VoiceTeam, plan *SubscriptionPlan) error {
	contract, err := team.PurchaseContract(plan)
	if err != nil {
		return err
	}
	if team.ContractJSON == "" {
		encoded, err := common.Marshal(contract)
		if err != nil {
			return err
		}
		team.ContractJSON = string(encoded)
	}
	team.Status = VoiceTeamStatusProvisioning
	if team.PreviousTeamId > 0 {
		team.Status = VoiceTeamStatusQueued
	}
	return tx.Model(team).Updates(map[string]any{"status": team.Status, "contract_json": team.ContractJSON}).Error
}

func activateVoiceTeamTx(tx *gorm.DB, team *VoiceTeam, plan *SubscriptionPlan, start int64) error {
	var members []VoiceTeamMember
	if err := tx.Where("team_id = ? AND refunded_at = 0", team.Id).Order("id ASC").Find(&members).Error; err != nil {
		return err
	}
	if len(members) != team.Size {
		return fmt.Errorf("voice team %d has %d members for %d seats", team.Id, len(members), team.Size)
	}
	contract, err := team.PurchaseContract(plan)
	if err != nil {
		return err
	}
	share := contract.Plan
	share.TotalAmount = share.TotalAmount / int64(team.Size)
	share.MaxPurchasePerUser = 0
	// A package never moves its members between groups: their voices are
	// routed by the group they already have.
	share.UpgradeGroup = ""
	share.DowngradeGroup = ""
	end, err := calcPlanEndTime(time.Unix(start, 0), &share)
	if err != nil {
		return err
	}
	nextReset := calcNextResetTime(time.Unix(start, 0), &share, end)
	lastReset := int64(0)
	if nextReset > 0 {
		lastReset = start
	}
	for i := range members {
		sub := &UserSubscription{}
		reused := members[i].UserSubscriptionId > 0 && team.PreviousTeamId == 0
		if reused {
			if err := tx.First(sub, members[i].UserSubscriptionId).Error; err != nil {
				return err
			}
		} else {
			// A renewal always gets a new subscription id. Old in-flight
			// settlement/refund records therefore cannot touch the new period.
			sub, err = CreateUserSubscriptionFromPlanTx(tx, members[i].UserId, &share, VoiceTeamSubscription)
			if err != nil {
				return err
			}
		}
		updates := map[string]any{
			"status":                "active",
			"amount_total":          share.TotalAmount,
			"start_time":            start,
			"end_time":              end,
			"upgrade_group":         share.UpgradeGroup,
			"downgrade_group":       share.DowngradeGroup,
			"allow_wallet_overflow": share.AllowWalletOverflow,
		}
		if !reused {
			updates["amount_used"] = 0
			updates["next_reset_time"] = nextReset
			updates["last_reset_time"] = lastReset
		}
		if err := tx.Model(sub).Updates(updates).Error; err != nil {
			return err
		}
		if team.PreviousTeamId > 0 {
			if err := tx.Model(&VoiceTeamCharUsage{}).Where("subscription_id = ?", sub.Id).Updates(map[string]any{
				"chars_limit": team.CharsPerMember(),
				"chars_used":  0,
				"period_end":  end,
				"updated_at":  common.GetTimestamp(),
			}).Error; err != nil {
				return err
			}
		}
		if err := tx.Model(&members[i]).Updates(map[string]any{
			"user_subscription_id": sub.Id,
			"chars_limit":          team.CharsPerMember(),
		}).Error; err != nil {
			return err
		}
		if team.PreviousTeamId > 0 {
			if err := tx.Model(&VoicePackageKey{}).Where("team_id = ? AND user_id = ? AND revoked_at = 0", team.PreviousTeamId, members[i].UserId).
				Updates(map[string]any{"team_id": team.Id, "member_id": members[i].Id}).Error; err != nil {
				return err
			}
		}
	}
	team.StartTime, team.EndTime = start, end
	team.Status = VoiceTeamStatusActive
	return tx.Model(team).Updates(map[string]any{
		"status":     team.Status,
		"start_time": team.StartTime,
		"end_time":   team.EndTime,
		"key_id":     team.KeyId,
	}).Error
}

// refundVoiceTeamTx returns every unrefunded share of a forming team to the
// wallet and closes the team.
func refundVoiceTeamTx(tx *gorm.DB, team *VoiceTeam, keepUserId int) ([]VoiceTeamCharge, error) {
	var members []VoiceTeamMember
	if err := tx.Where("team_id = ? AND refunded_at = 0", team.Id).Find(&members).Error; err != nil {
		return nil, err
	}
	now := common.GetTimestamp()
	var refunds []VoiceTeamCharge
	for _, member := range members {
		if member.UserId == keepUserId {
			continue
		}
		if member.PaidQuota < 0 {
			return nil, errors.New("invalid voice package refund amount")
		}
		if member.PaidQuota > 0 {
			if member.PaidQuota > common.MaxWalletQuota {
				return nil, ErrWalletQuotaLimitExceeded
			}
			result := tx.Model(&User{}).Where("id = ? AND quota <= ?", member.UserId, common.MaxWalletQuota-member.PaidQuota).
				Update("quota", gorm.Expr("quota + ?", member.PaidQuota))
			if result.Error != nil {
				return nil, result.Error
			}
			if result.RowsAffected != 1 {
				return nil, ErrWalletQuotaLimitExceeded
			}
			if err := enqueueVoiceWalletEventTx(tx, team, &member, "refund", int64(member.PaidQuota)); err != nil {
				return nil, err
			}
		}
		if err := tx.Model(&VoiceTeamMember{}).Where("id = ?", member.Id).Update("refunded_at", now).Error; err != nil {
			return nil, err
		}
		refunds = append(refunds, VoiceTeamCharge{UserId: member.UserId, Quota: member.PaidQuota, Refund: true})
	}
	return refunds, nil
}

// RefundOverdueVoiceTeams refunds teams that did not fill up before their
// deadline. Each team is settled in its own transaction under a row lock, so a
// member joining at the last second either completes the team or is refunded
// with the rest, never both.
func RefundOverdueVoiceTeams(limit int) ([]VoiceTeamCharge, int, error) {
	var due []VoiceTeam
	err := DB.Select("id", "plan_id").
		Where("status = ? AND form_deadline <= ?", VoiceTeamStatusForming, common.GetTimestamp()).
		Order("id ASC").Limit(limit).Find(&due).Error
	if err != nil {
		return nil, 0, err
	}
	var all []VoiceTeamCharge
	var failures []error
	settled := 0
	for _, target := range due {
		var refunds []VoiceTeamCharge
		err := DB.Transaction(func(tx *gorm.DB) error {
			var team VoiceTeam
			if _, err := lockVoiceTeamPlanTx(tx, target.PlanId); err != nil {
				return err
			}
			if err := lockForUpdate(tx).Where("id = ? AND plan_id = ?", target.Id, target.PlanId).First(&team).Error; err != nil {
				return err
			}
			if team.Status != VoiceTeamStatusForming || team.FormDeadline > common.GetTimestamp() {
				return nil
			}
			var err error
			refunds, err = refundVoiceTeamTx(tx, &team, 0)
			if err != nil {
				return err
			}
			return tx.Model(&team).Update("status", VoiceTeamStatusRefunded).Error
		})
		if err != nil {
			failures = append(failures, fmt.Errorf("voice team %d refund: %w", target.Id, err))
			continue
		}
		if refunds != nil {
			settled++
		}
		all = append(all, refunds...)
	}
	return all, settled, errors.Join(failures...)
}

// UpgradeVoiceTeamToSolo lets the leader stop waiting: the other members are
// refunded, the leader pays the rest of the full price, and the package
// starts as a team of one.
func UpgradeVoiceTeamToSolo(userId int, teamId int) (*VoiceTeam, []VoiceTeamCharge, error) {
	var target VoiceTeam
	if err := DB.Select("id", "plan_id").Where("id = ?", teamId).First(&target).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil, common.NewMessage("Team not found")
		}
		return nil, nil, err
	}
	var team VoiceTeam
	var charges []VoiceTeamCharge
	err := DB.Transaction(func(tx *gorm.DB) error {
		plan, err := lockVoiceTeamPlanTx(tx, target.PlanId)
		if err != nil {
			return err
		}
		if err := lockForUpdate(tx).Where("id = ? AND plan_id = ?", target.Id, target.PlanId).First(&team).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return common.NewMessage("Team not found")
			}
			return err
		}
		if team.LeaderId != userId {
			return common.NewMessage("Only the team leader can do this")
		}
		if team.Status != VoiceTeamStatusForming || team.FormDeadline <= common.GetTimestamp() || team.PreviousTeamId > 0 {
			return common.NewMessage("This team is no longer taking members")
		}
		contract, err := team.PurchaseContract(plan)
		if err != nil {
			return err
		}
		money, full := contract.Plan.PriceAmount, contract.FullQuota
		if team.ContractJSON == "" {
			encoded, err := common.Marshal(contract)
			if err != nil {
				return err
			}
			team.ContractJSON = string(encoded)
		}
		var leader VoiceTeamMember
		if err := tx.Where("team_id = ? AND user_id = ? AND refunded_at = 0", team.Id, userId).First(&leader).Error; err != nil {
			return err
		}
		if leader.PaidQuota < 0 || leader.PaidQuota > common.MaxWalletQuota {
			return errors.New("invalid voice package paid amount")
		}
		refunds, err := refundVoiceTeamTx(tx, &team, userId)
		if err != nil {
			return err
		}
		charges = append(charges, refunds...)
		if extra := full - leader.PaidQuota; extra > 0 {
			if err := deductVoiceTeamShareTx(tx, userId, extra); err != nil {
				return err
			}
			if err := tx.Model(&leader).Update("paid_quota", full).Error; err != nil {
				return err
			}
			solo := team
			solo.Size = 1
			if err := enqueueVoiceWalletEventTx(tx, &solo, &leader, "upgrade", -int64(extra)); err != nil {
				return err
			}
			charges = append(charges, VoiceTeamCharge{UserId: userId, Quota: extra})
		}
		team.Size = 1
		team.ShareQuota = full
		team.ShareMoney = money
		if err := tx.Model(&team).Updates(map[string]any{
			"size":        team.Size,
			"share_quota": team.ShareQuota,
			"share_money": team.ShareMoney,
		}).Error; err != nil {
			return err
		}
		return formVoiceTeamTx(tx, &team, plan)
	})
	if err != nil {
		return nil, nil, err
	}
	return &team, charges, nil
}

// ExpireEndedVoiceTeams closes running teams whose period is over and returns
// them, so the caller can release the account and stow extra clones.
func ExpireEndedVoiceTeams(limit int, teamIds ...int) ([]VoiceTeam, error) {
	var teams []VoiceTeam
	query := DB.Where("status = ? AND end_time <= ?", VoiceTeamStatusActive, common.GetTimestamp())
	if len(teamIds) > 0 {
		query = query.Where("id IN ?", teamIds)
	}
	err := query.Order("id ASC").Limit(limit).Find(&teams).Error
	if err != nil {
		return nil, err
	}
	expired := make([]VoiceTeam, 0, len(teams))
	for _, target := range teams {
		var ended *VoiceTeam
		err := DB.Transaction(func(tx *gorm.DB) error {
			plan, err := lockVoiceTeamPlanTx(tx, target.PlanId)
			if err != nil {
				return err
			}
			var team VoiceTeam
			if err := lockForUpdate(tx).First(&team, target.Id).Error; err != nil {
				return err
			}
			if team.Status != VoiceTeamStatusActive || team.EndTime > common.GetTimestamp() {
				return nil
			}
			var next VoiceTeam
			err = lockForUpdate(tx).Where("previous_team_id = ? AND status = ?", team.Id, VoiceTeamStatusQueued).First(&next).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if err == nil {
				next.KeyId = team.KeyId
				if next.KeyId == "" {
					return errors.New("renewing package has no dedicated account")
				}
				if err := activateVoiceTeamTx(tx, &next, plan, max(team.EndTime, common.GetTimestamp())); err != nil {
					return err
				}
				team.SettledAt = common.GetTimestamp()
			}
			team.Status = VoiceTeamStatusExpired
			if err := tx.Model(&team).Updates(map[string]any{"status": team.Status, "settled_at": team.SettledAt}).Error; err != nil {
				return err
			}
			ended = &team
			return nil
		})
		if err != nil {
			return expired, err
		}
		if ended != nil {
			expired = append(expired, *ended)
		}
	}
	return expired, nil
}

// ListUnsettledVoiceTeams returns ended teams whose clean-up has not finished.
func ListUnsettledVoiceTeams(limit int) ([]VoiceTeam, error) {
	var teams []VoiceTeam
	err := DB.Where("settled_at = 0 AND (status = ? OR (status = ? AND previous_team_id = 0))", VoiceTeamStatusExpired, VoiceTeamStatusRefunded).
		Order("id ASC").Limit(limit).Find(&teams).Error
	return teams, err
}

func MarkVoiceTeamSettled(teamId int) error {
	return DB.Model(&VoiceTeam{}).Where("id = ?", teamId).Update("settled_at", common.GetTimestamp()).Error
}

// ListUnboundVoiceTeams returns running teams that have no account of their
// own yet, so the task can claim one as soon as a spare is added.
func ListUnboundVoiceTeams(limit int) ([]VoiceTeam, error) {
	var teams []VoiceTeam
	err := DB.Where("key_id = ? AND (status = ? OR (status = ? AND end_time > ?))", "", VoiceTeamStatusProvisioning, VoiceTeamStatusActive, common.GetTimestamp()).
		Order("id ASC").Limit(limit).Find(&teams).Error
	return teams, err
}

// VoiceTeamMemberIds returns the users who paid into a team and were not
// refunded.
func VoiceTeamMemberIds(teamId int) ([]int, error) {
	var ids []int
	err := DB.Model(&VoiceTeamMember{}).Where("team_id = ? AND refunded_at = 0", teamId).
		Order("id ASC").Pluck("user_id", &ids).Error
	return ids, err
}

func SetVoiceTeamKeyId(teamId int, keyId string, claimToken ...string) error {
	if keyId == "" {
		return errors.New("empty voice package account")
	}
	var target VoiceTeam
	if err := DB.Select("id", "plan_id").First(&target, teamId).Error; err != nil {
		return err
	}
	return DB.Transaction(func(tx *gorm.DB) error {
		plan, err := lockVoiceTeamPlanTx(tx, target.PlanId)
		if err != nil {
			return err
		}
		var team VoiceTeam
		if err := lockForUpdate(tx).First(&team, teamId).Error; err != nil {
			return err
		}
		if len(claimToken) > 0 && (claimToken[0] == "" || team.ClaimToken != claimToken[0] || team.ClaimUntil <= common.GetTimestamp()) {
			return errors.New("voice package account claim lease expired")
		}
		if team.Status == VoiceTeamStatusActive && team.KeyId != "" {
			return nil
		}
		if team.Status == VoiceTeamStatusActive && team.EndTime <= common.GetTimestamp() {
			return common.NewMessage("This team can no longer be activated")
		}
		if team.Status != VoiceTeamStatusProvisioning && !(team.Status == VoiceTeamStatusActive && team.KeyId == "") {
			return common.NewMessage("This team cannot be activated")
		}
		team.KeyId = keyId
		start := common.GetTimestamp()
		if team.Status == VoiceTeamStatusActive && team.StartTime > 0 && team.EndTime > team.StartTime {
			// Legacy packages started their paid period before account binding.
			// Binding the missing account must not grant extra time.
			start = team.StartTime
		}
		return activateVoiceTeamTx(tx, &team, plan, start)
	})
}

// ClaimVoiceTeamProvisioning leases an account allocation attempt. Cancellation
// waits for the bounded attempt to finish, and abandoned leases expire.
func ClaimVoiceTeamProvisioning(teamId int) (string, error) {
	now := common.GetTimestamp()
	token, err := common.GenerateRandomCharsKey(32)
	if err != nil {
		return "", err
	}
	result := DB.Model(&VoiceTeam{}).Where("id = ? AND key_id = '' AND claim_until <= ? AND (status = ? OR (status = ? AND end_time > ?))", teamId, now,
		VoiceTeamStatusProvisioning, VoiceTeamStatusActive, now).Updates(map[string]any{"claim_until": now + 120, "claim_token": token})
	if result.Error != nil || result.RowsAffected != 1 {
		return "", result.Error
	}
	return token, nil
}

func ReleaseVoiceTeamProvisioning(teamId int, token string) error {
	return DB.Model(&VoiceTeam{}).Where("id = ? AND claim_token = ?", teamId, token).Updates(map[string]any{"claim_until": 0, "claim_token": ""}).Error
}

func chargeVoiceTeamRenewalMemberTx(tx *gorm.DB, team *VoiceTeam, userId int) error {
	var original VoiceTeamMember
	if err := tx.Where("team_id = ? AND user_id = ? AND refunded_at = 0", team.PreviousTeamId, userId).First(&original).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return common.NewMessage("Only original team members can renew this package")
		}
		return err
	}
	return deductVoiceTeamShareTx(tx, userId, team.ShareQuota)
}

// RenewVoiceTeam sells one next period, separately from the running package.
// The original team lock makes retries return the same order without charging.
func RenewVoiceTeam(userId, teamId int, confirmation ...VoiceTeamPurchaseConfirmation) (*VoiceTeam, error) {
	var target VoiceTeam
	if err := DB.Select("id", "plan_id").First(&target, teamId).Error; err != nil {
		return nil, err
	}
	var renewal VoiceTeam
	err := DB.Transaction(func(tx *gorm.DB) error {
		plan, err := lockVoicePackagePlanTx(tx, target.PlanId)
		if err != nil {
			return err
		}
		var previous VoiceTeam
		if err := lockForUpdate(tx).First(&previous, teamId).Error; err != nil {
			return err
		}
		if previous.LeaderId != userId {
			return common.NewMessage("Only the team leader can do this")
		}
		if previous.Status != VoiceTeamStatusActive || previous.EndTime <= common.GetTimestamp() || previous.KeyId == "" {
			return common.NewMessage("Only an active package can be renewed")
		}
		err = tx.Where("previous_team_id = ? AND status <> ?", previous.Id, VoiceTeamStatusRefunded).First(&renewal).Error
		if err == nil {
			return nil
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if operation_setting.GetVoicePackageSetting().PlanId != previous.PlanId {
			return common.NewMessage("Voice packages are not on sale yet")
		}
		setting := *operation_setting.GetVoicePackageSetting()
		quotaPerUnit := common.QuotaPerUnit
		money, quota, err := voiceTeamShare(plan, previous.Size, quotaPerUnit)
		if err != nil {
			return err
		}
		if len(confirmation) > 0 {
			version, err := voiceTeamQuoteVersion(plan, previous.Size, setting, quotaPerUnit)
			if err != nil {
				return err
			}
			if confirmation[0].ShareQuota != quota || (confirmation[0].QuoteVersion != "" && confirmation[0].QuoteVersion != version) {
				return common.NewMessage("The package price changed. Review the updated price and try again")
			}
		}
		code, err := common.GenerateRandomCharsKey(voiceTeamInviteLength)
		if err != nil {
			return err
		}
		now := common.GetTimestamp()
		root := previous.RootTeamId
		if root == 0 {
			root = previous.Id
		}
		renewal = VoiceTeam{PlanId: previous.PlanId, Size: previous.Size, LeaderId: userId, InviteCode: code,
			Status: VoiceTeamStatusForming, ShareQuota: quota, ShareMoney: money, CharsLimit: setting.Chars,
			CloneSlots: setting.CloneSlots, MaxOps: setting.MaxOps, PreviousTeamId: previous.Id, RootTeamId: root,
			FormDeadline: min(now+int64(setting.FormHours)*3600, previous.EndTime)}
		if err := snapshotVoiceTeamContract(&renewal, plan); err != nil {
			return err
		}
		if err := chargeVoiceTeamRenewalMemberTx(tx, &renewal, userId); err != nil {
			return err
		}
		if err := tx.Create(&renewal).Error; err != nil {
			return err
		}
		member := VoiceTeamMember{TeamId: renewal.Id, UserId: userId, PaidQuota: quota, JoinedAt: now}
		if err := tx.Create(&member).Error; err != nil {
			return err
		}
		if err := enqueueVoiceWalletEventTx(tx, &renewal, &member, "debit", -int64(quota)); err != nil {
			return err
		}
		if renewal.Size == 1 {
			return formVoiceTeamTx(tx, &renewal, plan)
		}
		return nil
	})
	return &renewal, err
}

func CancelVoiceTeam(userId, teamId int) (*VoiceTeam, error) {
	var target VoiceTeam
	if err := DB.Select("id", "plan_id").First(&target, teamId).Error; err != nil {
		return nil, err
	}
	var team VoiceTeam
	err := DB.Transaction(func(tx *gorm.DB) error {
		if _, err := lockVoiceTeamPlanTx(tx, target.PlanId); err != nil {
			return err
		}
		if err := lockForUpdate(tx).First(&team, teamId).Error; err != nil {
			return err
		}
		if team.LeaderId != userId {
			return common.NewMessage("Only the team leader can do this")
		}
		if team.Status == VoiceTeamStatusRefunded {
			return nil
		}
		if team.Status != VoiceTeamStatusForming && team.Status != VoiceTeamStatusProvisioning {
			return common.NewMessage("This team can no longer be cancelled")
		}
		if team.ClaimUntil > common.GetTimestamp() {
			return common.NewMessage("Your package is being activated. Try again shortly")
		}
		if _, err := refundVoiceTeamTx(tx, &team, 0); err != nil {
			return err
		}
		team.Status = VoiceTeamStatusRefunded
		return tx.Model(&team).Update("status", team.Status).Error
	})
	return &team, err
}

// Invitation states for a member's own ElevenLabs account. A waiting address
// was accepted before the package had an account; the claim job sends it once
// the account is bound.
const (
	VoiceTeamInviteWaiting = "waiting"
	VoiceTeamInviteSent    = "sent"
	VoiceTeamInviteJoined  = "joined"
	VoiceTeamInviteFailed  = "failed"
	VoiceTeamInviteRevoked = "revoked"
)

// SetVoiceTeamMemberInvite stores the address a paying member wants invited.
// A submitted address is immutable: an invitation may already have reached an
// external inbox, so replacing it silently would leave that address with access.
// The same address can be retried; a different one needs operator cleanup.
func SetVoiceTeamMemberInvite(teamId int, userId int, email string) (*VoiceTeamMember, error) {
	var member VoiceTeamMember
	err := DB.Where("team_id = ? AND user_id = ? AND refunded_at = 0", teamId, userId).First(&member).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if member.InviteEmail != "" && member.InviteEmail != email {
		return nil, common.NewMessage("This invitation address cannot be changed after submission")
	}
	if member.InviteEmail == email && (member.InviteStatus == VoiceTeamInviteSent || member.InviteStatus == VoiceTeamInviteJoined) {
		return &member, nil
	}
	if err := DB.Model(&VoiceTeamMember{}).Where("id = ?", member.Id).Updates(map[string]any{
		"invite_email":   email,
		"invite_status":  VoiceTeamInviteWaiting,
		"invite_sent_at": 0,
		"invite_error":   "",
	}).Error; err != nil {
		return nil, err
	}
	member.InviteEmail = email
	member.InviteStatus = VoiceTeamInviteWaiting
	member.InviteSentAt = 0
	member.InviteError = ""
	return &member, nil
}

// SetVoiceTeamMemberInviteResult records what the workspace answered, but only
// for the address that was actually sent and while it still needs a result.
// A late answer cannot mark a replaced address or overwrite a completed send.
func SetVoiceTeamMemberInviteResult(teamId int, userId int, email string, status string, errText string) error {
	values := map[string]any{"invite_status": status, "invite_error": errText}
	if status == VoiceTeamInviteSent || status == VoiceTeamInviteJoined {
		values["invite_sent_at"] = common.GetTimestamp()
	}
	return DB.Model(&VoiceTeamMember{}).
		Where("team_id = ? AND user_id = ? AND invite_email = ? AND invite_status IN ?",
			teamId, userId, email, []string{VoiceTeamInviteWaiting, VoiceTeamInviteFailed}).
		Updates(values).Error
}

// ListVoiceTeamInviteCandidates returns the members of a team whose address
// still needs an invitation, so the claim job can send them all at once.
func ListVoiceTeamInviteCandidates(teamId int) ([]VoiceTeamMember, error) {
	var members []VoiceTeamMember
	err := DB.Where("team_id = ? AND refunded_at = 0 AND invite_email <> '' AND invite_status IN ?",
		teamId, []string{VoiceTeamInviteWaiting, VoiceTeamInviteFailed}).
		Order("id ASC").Find(&members).Error
	return members, err
}

// ListVoiceTeamInviteAddresses returns every address ever submitted, including
// accepted members, so package settlement can remove all outside access.
func ListVoiceTeamInviteAddresses(teamId int) ([]VoiceTeamMember, error) {
	var members []VoiceTeamMember
	err := DB.Where("team_id = ? AND invite_email <> '' AND invite_status <> ?", teamId, VoiceTeamInviteRevoked).
		Order("id ASC").Find(&members).Error
	return members, err
}

// ListVoiceTeamInviteAddressesForRoot returns every address submitted across a
// renewal chain. Workspace access belongs to the root placement, so final
// settlement must revoke older member rows as well as the latest period's.
func ListVoiceTeamInviteAddressesForRoot(rootTeamId int) ([]VoiceTeamMember, error) {
	var members []VoiceTeamMember
	err := DB.Model(&VoiceTeamMember{}).
		Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
		Where("(CASE WHEN voice_teams.root_team_id > 0 THEN voice_teams.root_team_id ELSE voice_teams.id END) = ?", rootTeamId).
		Where("voice_team_members.invite_email <> '' AND voice_team_members.invite_status <> ?", VoiceTeamInviteRevoked).
		Order("voice_team_members.id ASC").Find(&members).Error
	return members, err
}

// MarkVoiceTeamMemberInviteRevoked records successful workspace cleanup.
func MarkVoiceTeamMemberInviteRevoked(teamId int, userId int, email string) error {
	return DB.Model(&VoiceTeamMember{}).
		Where("team_id = ? AND user_id = ? AND invite_email = ? AND invite_status <> ?", teamId, userId, email, VoiceTeamInviteRevoked).
		Updates(map[string]any{"invite_status": VoiceTeamInviteRevoked, "invite_error": ""}).Error
}

// ListVoiceTeamsWithPendingInvites returns running, bound teams with at least
// one address still waiting, so a lost claim-job handoff is retried later.
func ListVoiceTeamsWithPendingInvites(limit int) ([]VoiceTeam, error) {
	var teams []VoiceTeam
	pending := DB.Model(&VoiceTeamMember{}).
		Select("voice_team_members.team_id").
		Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
		Where("voice_teams.status = ? AND voice_teams.key_id <> '' AND voice_teams.end_time > ?", VoiceTeamStatusActive, common.GetTimestamp()).
		Where("voice_team_members.refunded_at = 0 AND voice_team_members.invite_email <> '' AND voice_team_members.invite_status IN ?",
			[]string{VoiceTeamInviteWaiting, VoiceTeamInviteFailed})
	err := DB.Where("id IN (?)", pending).Order("id ASC").Limit(limit).Find(&teams).Error
	return teams, err
}

// GetVoiceTeamById returns one team, or nil when it does not exist.
func GetVoiceTeamById(teamId int) (*VoiceTeam, error) {
	var team VoiceTeam
	err := DB.Where("id = ?", teamId).First(&team).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &team, nil
}

// activeVoiceTeamMembers selects the users of running teams; the stow rule
// and the entitlements both read it.
func activeVoiceTeamMembers(now int64) *gorm.DB {
	renewed := DB.Model(&VoiceTeam{}).Select("previous_team_id").Where("status = ?", VoiceTeamStatusQueued)
	return DB.Model(&VoiceTeamMember{}).
		Select("voice_team_members.user_id").
		Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
		Where("voice_team_members.refunded_at = 0 AND voice_teams.status = ? AND (voice_teams.end_time > ? OR voice_teams.id IN (?))",
			VoiceTeamStatusActive, now, renewed)
}

// ActiveVoiceTeamForUser returns the running team the user belongs to, or nil.
func ActiveVoiceTeamForUser(userId int) (*VoiceTeam, error) {
	if err := AdvanceVoiceTeamRenewalForUser(userId); err != nil {
		return nil, err
	}
	var team VoiceTeam
	err := DB.Joins("JOIN voice_team_members ON voice_team_members.team_id = voice_teams.id").
		Where("voice_team_members.user_id = ? AND voice_team_members.refunded_at = 0 AND voice_teams.status = ? AND voice_teams.end_time > ?",
			userId, VoiceTeamStatusActive, common.GetTimestamp()).
		Order("voice_teams.id DESC").
		First(&team).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &team, nil
}

// AdvanceVoiceTeamRenewalForUser makes a paid renewal effective at the normal
// entitlement entry point, without waiting for the background minute tick.
func AdvanceVoiceTeamRenewalForUser(userId int) error {
	var ids []int
	err := DB.Model(&VoiceTeam{}).Select("voice_teams.id").
		Joins("JOIN voice_team_members ON voice_team_members.team_id = voice_teams.id").
		Where("voice_team_members.user_id = ? AND voice_team_members.refunded_at = 0 AND voice_teams.status = ? AND voice_teams.end_time <= ?", userId, VoiceTeamStatusActive, common.GetTimestamp()).Pluck("voice_teams.id", &ids).Error
	if err != nil || len(ids) == 0 {
		return err
	}
	_, err = ExpireEndedVoiceTeams(len(ids), ids...)
	return err
}

// VoiceTeamMemberView is what a member sees of the others: a display name and
// whether they lead, never an id or an email.
type VoiceTeamMemberView struct {
	Name     string `json:"name"`
	IsLeader bool   `json:"is_leader"`
	IsSelf   bool   `json:"is_self"`
	JoinedAt int64  `json:"joined_at"`
}

// ListVoiceTeamMemberRecords returns every membership row for operators,
// including refunded seats. Invitation addresses remain hidden by json:"-".
func ListVoiceTeamMemberRecords(teamId int) ([]VoiceTeamMember, error) {
	var members []VoiceTeamMember
	err := DB.Where("team_id = ?", teamId).Order("id ASC").Find(&members).Error
	return members, err
}

// ListVoiceTeamMembers returns a team's paying members in join order.
func ListVoiceTeamMembers(team *VoiceTeam, viewerId int) ([]VoiceTeamMemberView, error) {
	var rows []struct {
		UserId      int
		Username    string
		DisplayName string
		JoinedAt    int64
	}
	err := DB.Model(&VoiceTeamMember{}).
		Select("voice_team_members.user_id, users.username, users.display_name, voice_team_members.joined_at").
		Joins("JOIN users ON users.id = voice_team_members.user_id").
		Where("voice_team_members.team_id = ? AND voice_team_members.refunded_at = 0", team.Id).
		Order("voice_team_members.id ASC").
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	views := make([]VoiceTeamMemberView, 0, len(rows))
	for _, row := range rows {
		name := strings.TrimSpace(row.DisplayName)
		if name == "" {
			name = maskVoiceTeamName(row.Username)
		}
		views = append(views, VoiceTeamMemberView{
			Name:     name,
			IsLeader: row.UserId == team.LeaderId,
			IsSelf:   row.UserId == viewerId,
			JoinedAt: row.JoinedAt,
		})
	}
	return views, nil
}

func maskVoiceTeamName(username string) string {
	runes := []rune(username)
	if len(runes) <= 1 {
		return username + "**"
	}
	return string(runes[0]) + "**" + string(runes[len(runes)-1])
}

// ListVoiceTeamsForUser returns the teams the user paid into, newest first,
// including refunded ones so the refund stays visible.
func ListVoiceTeamsForUser(userId int, limit int) ([]VoiceTeam, error) {
	var teams, history []VoiceTeam
	memberships := DB.Model(&VoiceTeamMember{}).Select("team_id").Where("user_id = ?", userId)
	originalMemberships := DB.Model(&VoiceTeamMember{}).Select("team_id").Where("user_id = ? AND refunded_at = 0", userId)
	liveStatuses := []string{VoiceTeamStatusForming, VoiceTeamStatusProvisioning, VoiceTeamStatusQueued, VoiceTeamStatusActive}
	if err := DB.Where("(id IN (?) OR previous_team_id IN (?)) AND status IN ?", memberships, originalMemberships, liveStatuses).
		Order("id DESC").Find(&teams).Error; err != nil {
		return nil, err
	}
	if err := DB.Where("(id IN (?) OR previous_team_id IN (?)) AND status NOT IN ?", memberships, originalMemberships, liveStatuses).
		Order("id DESC").Limit(limit).Find(&history).Error; err != nil {
		return nil, err
	}
	return append(teams, history...), nil
}

func GetVoiceTeamByInviteCode(inviteCode string) (*VoiceTeam, error) {
	var team VoiceTeam
	err := DB.Where("invite_code = ?", strings.TrimSpace(inviteCode)).First(&team).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &team, nil
}

func CountVoiceTeamMembers(teamId int) (int64, error) {
	var count int64
	err := DB.Model(&VoiceTeamMember{}).Where("team_id = ? AND refunded_at = 0", teamId).Count(&count).Error
	return count, err
}

// ListVoiceTeams is the admin view, newest first, optionally by status.
func ListVoiceTeams(status string, offset int, limit int) ([]VoiceTeam, int64, error) {
	query := DB.Model(&VoiceTeam{})
	if status != "" {
		query = query.Where("status = ?", status)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var teams []VoiceTeam
	err := query.Order("id DESC").Offset(offset).Limit(limit).Find(&teams).Error
	return teams, total, err
}

// GetVoiceTeamMembership returns the user's row in a team, refunded or not,
// or nil when the user never paid into it.
func GetVoiceTeamMembership(teamId int, userId int) (*VoiceTeamMember, error) {
	var member VoiceTeamMember
	err := DB.Where("team_id = ? AND user_id = ?", teamId, userId).First(&member).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &member, nil
}
