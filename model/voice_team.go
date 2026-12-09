package model

import (
	"errors"
	"fmt"
	"strings"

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
	VoiceTeamStatusForming  = "forming"
	VoiceTeamStatusActive   = "active"
	VoiceTeamStatusExpired  = "expired"
	VoiceTeamStatusRefunded = "refunded"

	VoiceTeamMaxSize       = 3
	VoiceTeamSubscription  = "voice_team"
	voiceTeamInviteLength  = 10
	voiceTeamPlacementName = "team-%d"
)

type VoiceTeam struct {
	Id         int     `json:"id"`
	PlanId     int     `json:"plan_id" gorm:"index;not null"`
	Size       int     `json:"size" gorm:"not null"`
	LeaderId   int     `json:"leader_id" gorm:"index;not null"`
	InviteCode string  `json:"invite_code" gorm:"type:varchar(16);uniqueIndex;not null"`
	Status     string  `json:"status" gorm:"type:varchar(16);index;not null"`
	ShareQuota int     `json:"share_quota" gorm:"not null;default:0"`
	ShareMoney float64 `json:"share_money" gorm:"type:decimal(10,6);not null;default:0"`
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
	return fmt.Sprintf(voiceTeamPlacementName, t.Id)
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

// VoiceTeamCharge is a wallet movement made inside a team transaction. The
// cache update and the log are written once the transaction has committed.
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
	if !plan.Enabled || plan.PriceAmount <= 0 || plan.TotalAmount <= 0 {
		return nil, common.NewMessage("Voice packages are not on sale yet")
	}
	if plan.AllowBalancePay != nil && !*plan.AllowBalancePay {
		return nil, common.NewMessage("Voice packages are not on sale yet")
	}
	return plan, nil
}

// VoiceTeamShare is one member's part of a package price: the amount shown
// and the wallet quota charged. Rounding goes up, so the shares never add up
// to less than the plan price.
func VoiceTeamShare(plan *SubscriptionPlan, size int) (float64, int, error) {
	if size < 1 || size > VoiceTeamMaxSize {
		return 0, 0, common.NewMessage("A team has one to three people")
	}
	if common.QuotaPerUnit <= 0 {
		return 0, 0, common.NewMessage("Quota unit is misconfigured")
	}
	share := decimal.NewFromFloat(plan.PriceAmount).Div(decimal.NewFromInt(int64(size)))
	quota, err := common.WalletQuotaFromDecimalStrict(share.Mul(decimal.NewFromFloat(common.QuotaPerUnit)).Ceil())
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
	var live int64
	err := tx.Model(&VoiceTeamMember{}).
		Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
		Where("voice_team_members.user_id = ? AND voice_team_members.refunded_at = 0 AND voice_teams.status IN ?",
			userId, []string{VoiceTeamStatusForming, VoiceTeamStatusActive}).
		Count(&live).Error
	if err != nil {
		return err
	}
	if live > 0 {
		return common.NewMessage("You already have a voice package or an open team")
	}
	return deductVoiceTeamShareTx(tx, userId, quota)
}

// CreateVoiceTeam opens a team of the given size and charges the leader's
// share. A team of one is formed right away.
func CreateVoiceTeam(userId int, size int) (*VoiceTeam, []VoiceTeamCharge, error) {
	if userId <= 0 {
		return nil, nil, errors.New("invalid user id")
	}
	setting := operation_setting.GetVoicePackageSetting()
	var team *VoiceTeam
	var charges []VoiceTeamCharge
	err := DB.Transaction(func(tx *gorm.DB) error {
		plan, err := voicePackagePlanTx(tx, setting.PlanId)
		if err != nil {
			return err
		}
		money, quota, err := VoiceTeamShare(plan, size)
		if err != nil {
			return err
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
			CharsLimit:   setting.Chars,
			CloneSlots:   setting.CloneSlots,
			MaxOps:       setting.MaxOps,
			FormDeadline: now + int64(setting.FormHours)*3600,
		}
		if err := tx.Create(team).Error; err != nil {
			return err
		}
		if err := tx.Create(&VoiceTeamMember{TeamId: team.Id, UserId: userId, PaidQuota: quota, JoinedAt: now}).Error; err != nil {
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
	var team VoiceTeam
	var charges []VoiceTeamCharge
	err := DB.Transaction(func(tx *gorm.DB) error {
		err := lockForUpdate(tx).Where("invite_code = ?", inviteCode).First(&team).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return common.NewMessage("This invite link is not valid")
		}
		if err != nil {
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
		if err := chargeVoiceTeamBuyerTx(tx, userId, team.ShareQuota); err != nil {
			return err
		}
		member := VoiceTeamMember{TeamId: team.Id, UserId: userId, PaidQuota: team.ShareQuota, JoinedAt: common.GetTimestamp()}
		if err := tx.Create(&member).Error; err != nil {
			return err
		}
		charges = append(charges, VoiceTeamCharge{UserId: userId, Quota: team.ShareQuota})
		if len(members)+1 < team.Size {
			return nil
		}
		plan, err := getSubscriptionPlanByIdTx(tx, team.PlanId)
		if err != nil {
			return err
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
	var members []VoiceTeamMember
	if err := tx.Where("team_id = ? AND refunded_at = 0", team.Id).Order("id ASC").Find(&members).Error; err != nil {
		return err
	}
	if len(members) != team.Size {
		return fmt.Errorf("voice team %d has %d members for %d seats", team.Id, len(members), team.Size)
	}
	share := *plan
	share.TotalAmount = plan.TotalAmount / int64(team.Size)
	share.MaxPurchasePerUser = 0
	// A package never moves its members between groups: their voices are
	// routed by the group they already have.
	share.UpgradeGroup = ""
	share.DowngradeGroup = ""
	for i := range members {
		sub, err := CreateUserSubscriptionFromPlanTx(tx, members[i].UserId, &share, VoiceTeamSubscription)
		if err != nil {
			return err
		}
		if err := tx.Model(&members[i]).Updates(map[string]any{
			"user_subscription_id": sub.Id,
			"chars_limit":          team.CharsPerMember(),
		}).Error; err != nil {
			return err
		}
		team.StartTime = sub.StartTime
		team.EndTime = sub.EndTime
	}
	team.Status = VoiceTeamStatusActive
	return tx.Model(team).Updates(map[string]any{
		"status":     team.Status,
		"start_time": team.StartTime,
		"end_time":   team.EndTime,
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
		if member.PaidQuota > 0 {
			if err := tx.Model(&User{}).Where("id = ?", member.UserId).
				Update("quota", gorm.Expr("quota + ?", member.PaidQuota)).Error; err != nil {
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
	var ids []int
	err := DB.Model(&VoiceTeam{}).
		Where("status = ? AND form_deadline <= ?", VoiceTeamStatusForming, common.GetTimestamp()).
		Order("id ASC").Limit(limit).Pluck("id", &ids).Error
	if err != nil {
		return nil, 0, err
	}
	var all []VoiceTeamCharge
	settled := 0
	for _, id := range ids {
		var refunds []VoiceTeamCharge
		err := DB.Transaction(func(tx *gorm.DB) error {
			var team VoiceTeam
			if err := lockForUpdate(tx).Where("id = ?", id).First(&team).Error; err != nil {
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
			return all, settled, err
		}
		if refunds != nil {
			settled++
		}
		all = append(all, refunds...)
	}
	return all, settled, nil
}

// UpgradeVoiceTeamToSolo lets the leader stop waiting: the other members are
// refunded, the leader pays the rest of the full price, and the package
// starts as a team of one.
func UpgradeVoiceTeamToSolo(userId int, teamId int) (*VoiceTeam, []VoiceTeamCharge, error) {
	var team VoiceTeam
	var charges []VoiceTeamCharge
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).Where("id = ?", teamId).First(&team).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return common.NewMessage("Team not found")
			}
			return err
		}
		if team.LeaderId != userId {
			return common.NewMessage("Only the team leader can do this")
		}
		if team.Status != VoiceTeamStatusForming {
			return common.NewMessage("This team is no longer taking members")
		}
		plan, err := getSubscriptionPlanByIdTx(tx, team.PlanId)
		if err != nil {
			return err
		}
		money, full, err := VoiceTeamShare(plan, 1)
		if err != nil {
			return err
		}
		var leader VoiceTeamMember
		if err := tx.Where("team_id = ? AND user_id = ? AND refunded_at = 0", team.Id, userId).First(&leader).Error; err != nil {
			return err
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
func ExpireEndedVoiceTeams(limit int) ([]VoiceTeam, error) {
	var teams []VoiceTeam
	err := DB.Where("status = ? AND end_time <= ?", VoiceTeamStatusActive, common.GetTimestamp()).
		Order("id ASC").Limit(limit).Find(&teams).Error
	if err != nil {
		return nil, err
	}
	expired := make([]VoiceTeam, 0, len(teams))
	for _, team := range teams {
		result := DB.Model(&VoiceTeam{}).Where("id = ? AND status = ?", team.Id, VoiceTeamStatusActive).
			Update("status", VoiceTeamStatusExpired)
		if result.Error != nil {
			return expired, result.Error
		}
		if result.RowsAffected == 1 {
			team.Status = VoiceTeamStatusExpired
			expired = append(expired, team)
		}
	}
	return expired, nil
}

// ListUnsettledVoiceTeams returns ended teams whose clean-up has not finished.
func ListUnsettledVoiceTeams(limit int) ([]VoiceTeam, error) {
	var teams []VoiceTeam
	err := DB.Where("status = ? AND settled_at = 0", VoiceTeamStatusExpired).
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
	err := DB.Where("status = ? AND key_id = ? AND end_time > ?", VoiceTeamStatusActive, "", common.GetTimestamp()).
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

func SetVoiceTeamKeyId(teamId int, keyId string) error {
	return DB.Model(&VoiceTeam{}).Where("id = ?", teamId).Update("key_id", keyId).Error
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
	return DB.Model(&VoiceTeamMember{}).
		Select("voice_team_members.user_id").
		Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
		Where("voice_team_members.refunded_at = 0 AND voice_teams.status = ? AND voice_teams.end_time > ?",
			VoiceTeamStatusActive, now)
}

// ActiveVoiceTeamForUser returns the running team the user belongs to, or nil.
func ActiveVoiceTeamForUser(userId int) (*VoiceTeam, error) {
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

// VoiceTeamMemberView is what a member sees of the others: a display name and
// whether they lead, never an id or an email.
type VoiceTeamMemberView struct {
	Name     string `json:"name"`
	IsLeader bool   `json:"is_leader"`
	IsSelf   bool   `json:"is_self"`
	JoinedAt int64  `json:"joined_at"`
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
	var teams []VoiceTeam
	err := DB.Joins("JOIN voice_team_members ON voice_team_members.team_id = voice_teams.id").
		Where("voice_team_members.user_id = ?", userId).
		Order("voice_teams.id DESC").Limit(limit).
		Find(&teams).Error
	return teams, err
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

// SettleVoiceTeamCharges updates the cached balances and writes one wallet
// log per movement, after the transaction that made them has committed.
func SettleVoiceTeamCharges(charges []VoiceTeamCharge, teamSize int) {
	for _, charge := range charges {
		if charge.Quota <= 0 {
			continue
		}
		if charge.Refund {
			syncCreditUserQuotaCache(charge.UserId, charge.Quota, "voice team refund")
			RecordLog(charge.UserId, LogTypeRefund, common.NewMessage("Voice package team refunded to wallet, quota returned: {{quota}}", map[string]any{
				"quota": charge.Quota,
			}))
			continue
		}
		if err := cacheDecrUserQuota(charge.UserId, int64(charge.Quota)); err != nil {
			common.SysLog(common.LogText("failed to decrease user quota cache after voice package purchase: %s", err.Error()))
		}
		RecordLog(charge.UserId, LogTypeTopup, common.NewMessage("Voice package paid with balance, team of {{size}}, quota deducted: {{quota}}", map[string]any{
			"size":  teamSize,
			"quota": charge.Quota,
		}))
	}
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
