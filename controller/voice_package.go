package controller

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting/operation_setting"

	kitdto "github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/bytedance/gopkg/util/gopool"
	"github.com/gin-gonic/gin"
)

const (
	// voicePackageAdapterModel finds the official speech channel for work that
	// has no request to resolve it from.
	voicePackageAdapterModel = "eleven-v4"
	voicePackageTick         = time.Minute
	voicePackageClaimEvery   = 10 * time.Minute
	voicePackageBatch        = 50
)

var (
	voicePackageTaskOnce  sync.Once
	voicePackageRunning   atomic.Bool
	voicePackageLastClaim atomic.Int64
)

// isVoicePackagePlan reports whether a plan is the voice package. It is sold
// only through the studio, where buying it also opens a team and its clone
// slots, so the ordinary subscription store neither lists nor sells it.
func isVoicePackagePlan(planId int) bool {
	packagePlanId := operation_setting.GetVoicePackageSetting().PlanId
	return packagePlanId > 0 && planId == packagePlanId
}

type voiceTeamView struct {
	Id             int                         `json:"id"`
	Size           int                         `json:"size"`
	Status         string                      `json:"status"`
	IsLeader       bool                        `json:"is_leader"`
	InviteCode     string                      `json:"invite_code,omitempty"`
	Members        []model.VoiceTeamMemberView `json:"members"`
	Invite         *voiceTeamInviteView        `json:"invite,omitempty"`
	ShareMoney     float64                     `json:"share_money"`
	ShareQuota     int                         `json:"share_quota"`
	CloneSlots     int                         `json:"clone_slots"`
	Chars          int                         `json:"chars"`
	Dedicated      bool                        `json:"dedicated"`
	Refunded       bool                        `json:"refunded"`
	FormDeadline   int64                       `json:"form_deadline"`
	StartTime      int64                       `json:"start_time"`
	EndTime        int64                       `json:"end_time"`
	CreatedAt      int64                       `json:"created_at"`
	MaxOps         int64                       `json:"max_ops"`
	Currency       string                      `json:"currency"`
	DurationUnit   string                      `json:"duration_unit"`
	DurationValue  int                         `json:"duration_value"`
	CustomSeconds  int64                       `json:"custom_seconds"`
	PreviousTeamId int                         `json:"previous_team_id"`
	NextStartTime  int64                       `json:"next_start_time"`
	UpgradeQuota   int                         `json:"upgrade_quota"`
	CanUpgrade     bool                        `json:"can_upgrade"`
	CanCancel      bool                        `json:"can_cancel"`
	CanRenew       bool                        `json:"can_renew"`
	CanJoin        bool                        `json:"can_join"`
	CanJoinReason  string                      `json:"can_join_reason"`
	RenewalQuote   map[string]any              `json:"renewal_quote,omitempty"`
}

// voiceTeamInviteView is the caller's own ElevenLabs invitation, never
// another member's address.
type voiceTeamInviteView struct {
	Email  string `json:"email"`
	Status string `json:"status"`
	SentAt int64  `json:"sent_at"`
	Error  string `json:"error,omitempty"`
}

func buildVoiceTeamView(team *model.VoiceTeam, viewerId int) (*voiceTeamView, error) {
	members, err := model.ListVoiceTeamMembers(team, viewerId)
	if err != nil {
		return nil, err
	}
	membership, err := model.GetVoiceTeamMembership(team.Id, viewerId)
	if err != nil {
		return nil, err
	}
	view := &voiceTeamView{
		Id:           team.Id,
		Size:         team.Size,
		Status:       team.Status,
		IsLeader:     team.LeaderId == viewerId,
		Members:      members,
		ShareMoney:   team.ShareMoney,
		ShareQuota:   team.ShareQuota,
		CloneSlots:   team.CloneSlotsPerMember(),
		Chars:        team.CharsPerMember(),
		Dedicated:    team.KeyId != "",
		Refunded:     membership != nil && membership.RefundedAt > 0,
		FormDeadline: team.FormDeadline,
		StartTime:    team.StartTime,
		EndTime:      team.EndTime,
		CreatedAt:    team.CreatedAt,
	}
	contract, err := team.PurchaseContract(nil)
	if err != nil {
		return nil, err
	}
	view.MaxOps = team.MaxOpsPerMember()
	view.Currency = contract.Plan.Currency
	view.DurationUnit, view.DurationValue, view.CustomSeconds = contract.Plan.DurationUnit, contract.Plan.DurationValue, contract.Plan.CustomSeconds
	view.PreviousTeamId = team.PreviousTeamId
	now := common.GetTimestamp()
	view.CanCancel = view.IsLeader && (team.Status == model.VoiceTeamStatusForming || team.Status == model.VoiceTeamStatusProvisioning) && team.ClaimUntil <= now
	view.CanUpgrade = view.IsLeader && team.PreviousTeamId == 0 && team.Status == model.VoiceTeamStatusForming && team.FormDeadline > now
	if membership != nil {
		view.UpgradeQuota = max(0, contract.FullQuota-membership.PaidQuota)
	}
	view.CanJoin = membership == nil && team.Status == model.VoiceTeamStatusForming && team.FormDeadline > now
	if !view.CanJoin {
		view.CanJoinReason = "This team is no longer taking members"
	}
	if membership != nil {
		view.CanJoinReason = "You are already in this team"
	}
	if team.PreviousTeamId > 0 {
		var previous model.VoiceTeam
		if err := model.DB.First(&previous, team.PreviousTeamId).Error; err != nil {
			return nil, err
		}
		view.NextStartTime = previous.EndTime
		original, err := model.GetVoiceTeamMembership(previous.Id, viewerId)
		if err != nil {
			return nil, err
		}
		if original == nil || original.RefundedAt > 0 {
			view.CanJoin = false
			view.CanJoinReason = "Only original team members can renew this package"
		}
	} else if view.CanJoin {
		var count int64
		if err := model.DB.Model(&model.VoiceTeamMember{}).Joins("JOIN voice_teams ON voice_teams.id = voice_team_members.team_id").
			Where("voice_team_members.user_id = ? AND voice_team_members.refunded_at = 0 AND voice_teams.status IN ?", viewerId,
				[]string{model.VoiceTeamStatusForming, model.VoiceTeamStatusProvisioning, model.VoiceTeamStatusQueued, model.VoiceTeamStatusActive}).Count(&count).Error; err != nil {
			return nil, err
		}
		if count > 0 {
			view.CanJoin = false
			view.CanJoinReason = "You already have a voice package or an open team"
		}
	}
	if view.IsLeader && team.Status == model.VoiceTeamStatusActive && team.EndTime > now && team.KeyId != "" {
		var count int64
		if err := model.DB.Model(&model.VoiceTeam{}).Where("previous_team_id = ? AND status <> ?", team.Id, model.VoiceTeamStatusRefunded).Count(&count).Error; err != nil {
			return nil, err
		}
		if plan, err := model.VoicePackagePlan(); err == nil && plan.Id == team.PlanId && count == 0 {
			money, quota, err := model.VoiceTeamShare(plan, team.Size)
			if err != nil {
				return nil, err
			}
			settings := operation_setting.GetVoicePackageSetting()
			view.CanRenew = true
			version, err := model.VoiceTeamQuoteVersion(plan, team.Size)
			if err != nil {
				return nil, err
			}
			view.RenewalQuote = map[string]any{"share_money": money, "share_quota": quota, "clone_slots": settings.CloneSlots / team.Size,
				"chars": settings.Chars / team.Size, "max_ops": settings.MaxOps / team.Size, "currency": plan.Currency,
				"duration_unit": plan.DurationUnit, "duration_value": plan.DurationValue, "custom_seconds": plan.CustomSeconds, "quote_version": version}
		}
	}
	// The link only matters while seats are open, and only to people inside.
	if team.Status == model.VoiceTeamStatusForming && ((membership != nil && membership.RefundedAt == 0) || view.CanJoin && team.PreviousTeamId > 0) {
		view.InviteCode = team.InviteCode
	}
	if membership != nil && membership.RefundedAt == 0 && membership.InviteEmail != "" {
		view.Invite = &voiceTeamInviteView{
			Email:  membership.InviteEmail,
			Status: membership.InviteStatus,
			SentAt: membership.InviteSentAt,
			Error:  membership.InviteError,
		}
	}
	return view, nil
}

// GetVoicePackage shows what is on sale and the caller's own teams.
func GetVoicePackage(c *gin.Context) {
	userId := c.GetInt("id")
	if err := model.AdvanceVoiceTeamRenewalForUser(userId); err != nil {
		common.ApiError(c, err)
		return
	}
	settings := *operation_setting.GetVoicePackageSetting()
	response := gin.H{
		"on_sale":     false,
		"clone_slots": settings.CloneSlots,
		"chars":       settings.Chars,
		"max_ops":     settings.MaxOps,
		"form_hours":  settings.FormHours,
		"max_size":    model.VoiceTeamMaxSize,
	}
	var wallet model.User
	if err := model.DB.Select("quota").First(&wallet, userId).Error; err != nil {
		common.ApiError(c, err)
		return
	}
	response["wallet_quota"] = wallet.Quota
	if plan, err := model.VoicePackagePlan(); err == nil {
		options := make([]gin.H, 0, model.VoiceTeamMaxSize)
		for size := 1; size <= model.VoiceTeamMaxSize; size++ {
			money, quota, err := model.VoiceTeamShare(plan, size)
			if err != nil {
				continue
			}
			version, err := model.VoiceTeamQuoteVersion(plan, size)
			if err != nil {
				common.ApiError(c, err)
				return
			}
			options = append(options, gin.H{
				"quote_version": version,
				"size":          size,
				"share_money":   money,
				"share_quota":   quota,
				"clone_slots":   settings.CloneSlots / size,
				"chars":         settings.Chars / size,
				"max_ops":       settings.MaxOps / size,
			})
		}
		response["on_sale"] = len(options) > 0
		response["plan"] = gin.H{
			"title":          plan.Title,
			"price_amount":   plan.PriceAmount,
			"currency":       plan.Currency,
			"duration_unit":  plan.DurationUnit,
			"duration_value": plan.DurationValue,
			"custom_seconds": plan.CustomSeconds,
		}
		response["options"] = options
	}
	teams, err := model.ListVoiceTeamsForUser(userId, 10)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	views := make([]*voiceTeamView, 0, len(teams))
	for i := range teams {
		view, err := buildVoiceTeamView(&teams[i], userId)
		if err != nil {
			common.ApiError(c, err)
			return
		}
		views = append(views, view)
	}
	response["teams"] = views
	common.ApiSuccess(c, response)
}

// CreateVoicePackageTeam buys a package alone or opens a team for friends.
func CreateVoicePackageTeam(c *gin.Context) {
	var request struct {
		Size                 int    `json:"size"`
		ExpectedShareQuota   *int   `json:"expected_share_quota"`
		ExpectedQuoteVersion string `json:"expected_quote_version"`
	}
	if err := common.DecodeJson(c.Request.Body, &request); err != nil {
		common.ApiError(c, common.NewMessage("Invalid request"))
		return
	}
	userId := c.GetInt("id")
	var expected []model.VoiceTeamPurchaseConfirmation
	if request.ExpectedShareQuota != nil {
		expected = append(expected, model.VoiceTeamPurchaseConfirmation{ShareQuota: *request.ExpectedShareQuota, QuoteVersion: request.ExpectedQuoteVersion})
	}
	team, _, err := model.CreateVoiceTeam(userId, request.Size, expected...)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	finishVoiceTeamPurchase(team)
	respondVoiceTeam(c, team, userId)
}

// PreviewVoicePackageTeam shows an invite before the visitor pays.
func PreviewVoicePackageTeam(c *gin.Context) {
	userId := c.GetInt("id")
	team, err := model.GetVoiceTeamByInviteCode(c.Param("code"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if team == nil {
		common.ApiError(c, common.NewMessage("This invite link is not valid"))
		return
	}
	view, err := buildVoiceTeamView(team, userId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	joined := false
	for _, member := range view.Members {
		joined = joined || member.IsSelf
	}
	var wallet model.User
	if err := model.DB.Select("quota").First(&wallet, userId).Error; err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, struct {
		*voiceTeamView
		Joined      bool `json:"joined"`
		WalletQuota int  `json:"wallet_quota"`
	}{view, joined, wallet.Quota})
}

func RenewVoicePackageTeam(c *gin.Context) {
	teamId, err := strconv.Atoi(c.Param("id"))
	if err != nil || teamId <= 0 {
		common.ApiError(c, common.NewMessage("Team not found"))
		return
	}
	var request struct {
		ExpectedShareQuota   *int   `json:"expected_share_quota"`
		ExpectedQuoteVersion string `json:"expected_quote_version"`
	}
	if err := common.DecodeJson(c.Request.Body, &request); err != nil {
		common.ApiError(c, common.NewMessage("Invalid request"))
		return
	}
	var expected []model.VoiceTeamPurchaseConfirmation
	if request.ExpectedShareQuota != nil {
		expected = append(expected, model.VoiceTeamPurchaseConfirmation{ShareQuota: *request.ExpectedShareQuota, QuoteVersion: request.ExpectedQuoteVersion})
	}
	team, err := model.RenewVoiceTeam(c.GetInt("id"), teamId, expected...)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	respondVoiceTeam(c, team, c.GetInt("id"))
}

func CancelVoicePackageTeam(c *gin.Context) {
	teamId, err := strconv.Atoi(c.Param("id"))
	if err != nil || teamId <= 0 {
		common.ApiError(c, common.NewMessage("Team not found"))
		return
	}
	team, err := model.CancelVoiceTeam(c.GetInt("id"), teamId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	respondVoiceTeam(c, team, c.GetInt("id"))
}

// JoinVoicePackageTeam pays one share of an open team.
func JoinVoicePackageTeam(c *gin.Context) {
	userId := c.GetInt("id")
	team, _, err := model.JoinVoiceTeam(userId, c.Param("code"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	finishVoiceTeamPurchase(team)
	respondVoiceTeam(c, team, userId)
}

// UpgradeVoicePackageTeam lets a leader stop waiting and take the whole
// package; the others get their share back.
func UpgradeVoicePackageTeam(c *gin.Context) {
	userId := c.GetInt("id")
	teamId, err := strconv.Atoi(c.Param("id"))
	if err != nil || teamId <= 0 {
		common.ApiError(c, common.NewMessage("Team not found"))
		return
	}
	team, _, err := model.UpgradeVoiceTeamToSolo(userId, teamId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	finishVoiceTeamPurchase(team)
	respondVoiceTeam(c, team, userId)
}

// InviteVoiceTeamMember lets a paying member have their own ElevenLabs
// account invited into the package's workspace. The address is stored even
// before the package has an account; the claim job sends it once bound.
func InviteVoiceTeamMember(c *gin.Context) {
	userId := c.GetInt("id")
	teamId, err := strconv.Atoi(c.Param("id"))
	if err != nil || teamId <= 0 {
		common.ApiError(c, common.NewMessage("Team not found"))
		return
	}
	var request struct {
		Email string `json:"email"`
	}
	if err := common.DecodeJson(c.Request.Body, &request); err != nil {
		common.ApiError(c, common.NewMessage("Invalid request"))
		return
	}
	email, err := normalizeVoiceInviteEmail(request.Email)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	team, err := model.GetVoiceTeamById(teamId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if team == nil {
		common.ApiError(c, common.NewMessage("Team not found"))
		return
	}
	if team.Status != model.VoiceTeamStatusForming && team.Status != model.VoiceTeamStatusProvisioning && team.Status != model.VoiceTeamStatusActive {
		common.ApiError(c, common.NewMessage("This voice package has ended"))
		return
	}
	if team.PreviousTeamId > 0 {
		common.ApiError(c, common.NewMessage("Your existing workspace access continues through renewal"))
		return
	}
	voiceTeamInviteMu.Lock()
	stored, err := model.SetVoiceTeamMemberInvite(teamId, userId, email)
	if err != nil {
		voiceTeamInviteMu.Unlock()
		common.ApiError(c, err)
		return
	}
	if stored == nil {
		voiceTeamInviteMu.Unlock()
		common.ApiError(c, common.NewMessage("You are not a member of this team"))
		return
	}
	// The claim job may have bound the account after the first read.
	team, err = model.GetVoiceTeamById(teamId)
	if err != nil {
		voiceTeamInviteMu.Unlock()
		common.ApiError(c, err)
		return
	}
	if team != nil && team.Status == model.VoiceTeamStatusActive && team.KeyId != "" {
		sendVoiceTeamInviteLocked(c.Request.Context(), team, userId, email)
	}
	voiceTeamInviteMu.Unlock()
	view, err := buildVoiceTeamView(team, userId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, view)
}

var voiceInviteEmailPattern = regexp.MustCompile(`^[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,190}\.[A-Za-z]{2,24}$`)

func normalizeVoiceInviteEmail(raw string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(raw))
	if len(email) > 254 || !voiceInviteEmailPattern.MatchString(email) {
		return "", common.NewMessage("Invalid email address")
	}
	return email, nil
}

// voiceTeamInviteMu serializes workspace invitations so a retried click and
// the claim job cannot send the same address twice at the same moment.
var voiceTeamInviteMu sync.Mutex

// sendVoiceTeamInvite asks the adapter to invite one member. The mutex also
// covers the membership re-read, so a retry and the background sweep cannot
// both send the same pending address.
func sendVoiceTeamInvite(ctx context.Context, team *model.VoiceTeam, userId int, email string) {
	voiceTeamInviteMu.Lock()
	defer voiceTeamInviteMu.Unlock()
	sendVoiceTeamInviteLocked(ctx, team, userId, email)
}

func sendVoiceTeamInviteLocked(ctx context.Context, team *model.VoiceTeam, userId int, email string) {
	if team.Status != model.VoiceTeamStatusActive || team.KeyId == "" {
		return
	}
	member, err := model.GetVoiceTeamMembership(team.Id, userId)
	if err != nil || member == nil || member.RefundedAt != 0 || member.InviteEmail != email ||
		(member.InviteStatus != model.VoiceTeamInviteWaiting && member.InviteStatus != model.VoiceTeamInviteFailed) {
		return
	}
	body, err := common.Marshal(map[string]string{"team": team.PlacementName(), "email": email})
	if err != nil {
		return
	}
	channel, err := voicePackageAdapterChannel()
	if err != nil {
		common.SysError(fmt.Sprintf("voice package %d invite unavailable", team.Id))
		_ = model.SetVoiceTeamMemberInviteResult(team.Id, userId, email, model.VoiceTeamInviteFailed, "invite_unavailable")
		return
	}
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/official-accounts/invite", body, "application/json")
	if err != nil {
		common.SysError(fmt.Sprintf("voice package %d invite transport failed", team.Id))
		_ = model.SetVoiceTeamMemberInviteResult(team.Id, userId, email, model.VoiceTeamInviteFailed, "invite_unavailable")
		return
	}
	if status < 200 || status >= 300 {
		// Provider detail can contain the invited address; keep it out of logs.
		common.SysError(fmt.Sprintf("voice package %d invite answered %d", team.Id, status))
		code := "invite_failed"
		switch status {
		case http.StatusConflict:
			code = "package_account_not_ready"
		case http.StatusForbidden:
			code = "invite_forbidden"
		case http.StatusBadGateway, http.StatusServiceUnavailable:
			code = "invite_unavailable"
		}
		_ = model.SetVoiceTeamMemberInviteResult(team.Id, userId, email, model.VoiceTeamInviteFailed, code)
		return
	}
	var answer struct {
		Status string `json:"status"`
	}
	if err := common.Unmarshal(payload, &answer); err != nil {
		_ = model.SetVoiceTeamMemberInviteResult(team.Id, userId, email, model.VoiceTeamInviteFailed, "invite_failed")
		return
	}
	switch answer.Status {
	case "invited":
		_ = model.SetVoiceTeamMemberInviteResult(team.Id, userId, email, model.VoiceTeamInviteSent, "")
	case "already_member":
		_ = model.SetVoiceTeamMemberInviteResult(team.Id, userId, email, model.VoiceTeamInviteJoined, "")
	default:
		_ = model.SetVoiceTeamMemberInviteResult(team.Id, userId, email, model.VoiceTeamInviteFailed, "invite_failed")
	}
}

// invitePendingVoiceTeamMembers sends the invitations that waited for the
// package's own account. It runs after an account is bound.
func invitePendingVoiceTeamMembers(ctx context.Context, team *model.VoiceTeam) {
	members, err := model.ListVoiceTeamInviteCandidates(team.Id)
	if err != nil {
		common.SysError(fmt.Sprintf("voice package %d invite query failed: %s", team.Id, err.Error()))
		return
	}
	for _, member := range members {
		sendVoiceTeamInvite(ctx, team, member.UserId, member.InviteEmail)
	}
}

// AdminListVoicePackageTeams lists every team for the operator.
func AdminListVoicePackageTeams(c *gin.Context) {
	pageInfo := common.GetPageQuery(c)
	teams, total, err := model.ListVoiceTeams(c.Query("status"), pageInfo.GetStartIdx(), pageInfo.GetPageSize())
	if err != nil {
		common.ApiError(c, err)
		return
	}
	items := make([]gin.H, 0, len(teams))
	for i := range teams {
		members, err := model.ListVoiceTeamMemberRecords(teams[i].Id)
		if err != nil {
			common.ApiError(c, err)
			return
		}
		item := gin.H{"team": teams[i], "members": members}
		if teams[i].PreviousTeamId > 0 {
			var previous model.VoiceTeam
			if err := model.DB.Select("id", "end_time").First(&previous, teams[i].PreviousTeamId).Error; err != nil {
				common.ApiError(c, err)
				return
			}
			item["next_start_time"] = previous.EndTime
		}
		items = append(items, item)
	}
	pageInfo.SetTotal(int(total))
	pageInfo.SetItems(items)
	common.ApiSuccess(c, pageInfo)
}

// GetOfficialAccountRegistry and the routes below are the operator's view of
// the bought accounts: which serve the pool, which are held for packages,
// and when each one ends.
func GetOfficialAccountRegistry(c *gin.Context) {
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, "/v1/official-accounts", nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "读取官方账号列表失败: "+err.Error())
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

func AddOfficialAccount(c *gin.Context) {
	proxyVoiceToolJSON(c, "/v1/official-accounts/add", true)
}

func SweepOfficialAccounts(c *gin.Context) {
	proxyVoiceToolJSON(c, "/v1/official-accounts/sweep", false)
}

func UpdateOfficialAccount(c *gin.Context) {
	ref := c.Param("id")
	if len(ref) < 8 || len(ref) > 16 {
		common.ApiErrorMsg(c, "账号编号不对")
		return
	}
	for _, char := range ref {
		if (char < '0' || char > '9') && (char < 'a' || char > 'f') {
			common.ApiErrorMsg(c, "账号编号不对")
			return
		}
	}
	proxyVoiceToolJSON(c, "/v1/official-accounts/"+ref, true)
}

func respondVoiceTeam(c *gin.Context, team *model.VoiceTeam, userId int) {
	view, err := buildVoiceTeamView(team, userId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, view)
}

// finishVoiceTeamPurchase claims a dedicated account once the committed package
// starts. Durable wallet events already own balance and log projection.
func finishVoiceTeamPurchase(team *model.VoiceTeam) {
	if team.Status != model.VoiceTeamStatusProvisioning {
		return
	}
	teamCopy := *team
	gopool.Go(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if err := claimVoiceTeamAccount(ctx, &teamCopy); err != nil {
			common.SysError(fmt.Sprintf("voice package %d could not claim an account: %s", teamCopy.Id, err.Error()))
		}
	})
}

// voicePackageAdapterChannel finds the private ElevenLabs adapter used for a
// package's account and clones. The ordinary official group may run on Fish, so
// package placement must never resolve through it.
func voicePackageAdapterChannel() (*model.Channel, error) {
	return voiceAdapterChannelForGroup(model.ElevenLabsCloneGroup)
}

func officialVoiceAdapterChannel() (*model.Channel, error) {
	return voiceAdapterChannelForGroup(model.OfficialCloneGroup)
}

func voiceAdapterChannelForGroup(group string) (*model.Channel, error) {
	filter := []dto.ChannelFilter{{Kind: dto.FilterRequestPath, RequestPath: "/v1/audio/speech"}}
	channel, err := model.GetChannel(group, voicePackageAdapterModel, 0, filter)
	if err != nil {
		return nil, err
	}
	if channel == nil || channel.Status != common.ChannelStatusEnabled || len(channel.GetKeys()) == 0 {
		return nil, fmt.Errorf("the %s voice channel is not available", group)
	}
	return channel, nil
}

func voicePackageAdapterPost(ctx context.Context, path string, team *model.VoiceTeam, out any) error {
	channel, err := voicePackageAdapterChannel()
	if err != nil {
		return err
	}
	payload := map[string]any{"team": team.PlacementName()}
	if team.Status == model.VoiceTeamStatusRefunded || team.Status == model.VoiceTeamStatusExpired {
		payload["cancelled"] = true
	}
	body, err := common.Marshal(payload)
	if err != nil {
		return err
	}
	status, response, err := voiceAdapterRequest(ctx, channel, http.MethodPost, path, body, "application/json")
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("adapter answered %d", status)
	}
	if out == nil {
		return nil
	}
	return common.Unmarshal(response, out)
}

// claimVoiceTeamAccount binds a spare account to a running package. With no
// spare left the package stays unbound and its speech and clone operations fail
// closed until an account is available; they never fall back to the public pool.
func claimVoiceTeamAccount(ctx context.Context, team *model.VoiceTeam) error {
	claimedLease, err := model.ClaimVoiceTeamProvisioning(team.Id)
	if err != nil || claimedLease == "" {
		return err
	}
	defer func() {
		if err := model.ReleaseVoiceTeamProvisioning(team.Id, claimedLease); err != nil {
			common.SysError("voice package claim lease release failed: " + err.Error())
		}
	}()
	var claimed struct {
		KeyId *string `json:"key_id"`
	}
	if err := voicePackageAdapterPost(ctx, "/v1/official-accounts/claim", team, &claimed); err != nil {
		return err
	}
	if claimed.KeyId == nil || *claimed.KeyId == "" {
		return nil
	}
	if err := model.SetVoiceTeamKeyId(team.Id, *claimed.KeyId, claimedLease); err != nil {
		return err
	}
	activated, err := model.GetVoiceTeamById(team.Id)
	if err != nil {
		return err
	}
	if activated != nil {
		invitePendingVoiceTeamMembers(ctx, activated)
	}
	return nil
}

// revokeVoiceTeamWorkspaceAccess removes both pending invitations and accepted
// members before the dedicated account goes back to the pool. Any failure
// keeps the account bound for a later retry, so outside access never outlives
// the paid period by accident.
func revokeVoiceTeamWorkspaceAccess(ctx context.Context, team *model.VoiceTeam) error {
	rootTeamId := team.RootTeamId
	if rootTeamId == 0 {
		rootTeamId = team.Id
	}
	members, err := model.ListVoiceTeamInviteAddressesForRoot(rootTeamId)
	if err != nil {
		return err
	}
	if len(members) == 0 {
		return nil
	}
	channel, err := voicePackageAdapterChannel()
	if err != nil {
		return err
	}
	for _, member := range members {
		body, err := common.Marshal(map[string]string{"team": team.PlacementName(), "email": member.InviteEmail})
		if err != nil {
			return err
		}
		status, _, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/official-accounts/revoke-invite", body, "application/json")
		if err != nil {
			return err
		}
		if status < 200 || status >= 300 {
			return fmt.Errorf("workspace access revocation answered %d", status)
		}
		if err := model.MarkVoiceTeamMemberInviteRevoked(member.TeamId, member.UserId, member.InviteEmail); err != nil {
			return err
		}
	}
	return nil
}

// settleEndedVoiceTeam returns an ended package's account to the pool and
// stows the clones its members no longer have room for. Their recordings
// stay, so any of them can be restored later.
func settleEndedVoiceTeam(ctx context.Context, team *model.VoiceTeam) error {
	// An invitation already in flight must finish before workspace cleanup and
	// account release; otherwise it could recreate access after the deletes.
	voiceTeamInviteMu.Lock()
	err := revokeVoiceTeamWorkspaceAccess(ctx, team)
	if err == nil && team.SettledAt == 0 {
		// Revocation is placement-based and idempotent, so also run it when the
		// gateway crashed between the adapter's claim and its own KeyId write.
		err = voicePackageAdapterPost(ctx, "/v1/official-accounts/release", team, nil)
	}
	voiceTeamInviteMu.Unlock()
	if err != nil {
		return err
	}
	if team.Status == model.VoiceTeamStatusRefunded || team.SettledAt != 0 {
		return model.MarkVoiceTeamSettled(team.Id)
	}
	memberIds, err := model.VoiceTeamMemberIds(team.Id)
	if err != nil {
		return err
	}
	officialCloneMu.Lock()
	defer officialCloneMu.Unlock()
	now := common.GetTimestamp()
	for _, userId := range memberIds {
		stowed := 0
		for _, group := range []string{model.ElevenLabsCloneGroup, model.OfficialCloneGroup} {
			limit := model.OfficialCloneLimitForUser(userId)
			if group == model.ElevenLabsCloneGroup {
				limit = model.VoicePackageCloneLimitForUser(userId)
			}
			extra, err := model.PickOfficialClonesBeyondForGroup(userId, group, limit)
			if err != nil {
				return err
			}
			if len(extra) == 0 {
				continue
			}
			var channel *model.Channel
			if group == model.ElevenLabsCloneGroup {
				channel, err = voicePackageAdapterChannel()
			} else {
				channel, err = officialVoiceAdapterChannel()
			}
			if err != nil {
				return err
			}
			for i := range extra {
				if err := stowOfficialCloneRecord(ctx, channel, &extra[i], now); err != nil {
					return err
				}
				stowed++
			}
		}
		if stowed > 0 {
			notifyOfficialCloneOwner(userId, kitdto.NotifyTypeVoiceCloneStowed,
				"你的语音套餐到期了",
				fmt.Sprintf("套餐到期后，有 %d 个官方克隆暂时收起了，录音都还在。想继续用哪一个，打开音色工坊（%s）点「启用」就好；想全部留着，可以再开一个套餐。", stowed, voiceStudioLink()),
			)
		}
	}
	return model.MarkVoiceTeamSettled(team.Id)
}

// StartVoicePackageTask refunds teams that did not fill up in time, ends
// packages whose period is over, and binds running packages to accounts.
func StartVoicePackageTask() {
	voicePackageTaskOnce.Do(func() {
		if !common.IsMasterNode {
			return
		}
		gopool.Go(func() {
			ticker := time.NewTicker(voicePackageTick)
			defer ticker.Stop()
			runVoicePackageTaskOnce()
			for range ticker.C {
				runVoicePackageTaskOnce()
			}
		})
	})
}

func runVoicePackageTaskOnce() {
	if !voicePackageRunning.CompareAndSwap(false, true) {
		return
	}
	defer voicePackageRunning.Store(false)
	if err := model.BackfillVoiceTeamContracts(voicePackageBatch); err != nil {
		common.SysError("voice package contract backfill failed: " + err.Error())
	}

	_, settled, err := model.RefundOverdueVoiceTeams(voicePackageBatch)
	if err != nil {
		common.SysError("voice package refund failed: " + err.Error())
	} else if settled > 0 {
		common.SysLog(fmt.Sprintf("voice packages refunded: teams=%d", settled))
	}
	if _, err := model.ExpireEndedVoiceTeams(voicePackageBatch); err != nil {
		common.SysError("voice package expiry failed: " + err.Error())
	}
	ended, err := model.ListUnsettledVoiceTeams(voicePackageBatch)
	if err != nil {
		common.SysError("voice package settle query failed: " + err.Error())
	}
	for i := range ended {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		err := settleEndedVoiceTeam(ctx, &ended[i])
		cancel()
		if err != nil {
			common.SysError(fmt.Sprintf("voice package %d settle failed: %s", ended[i].Id, err.Error()))
		}
	}
	pendingInvites, err := model.ListVoiceTeamsWithPendingInvites(voicePackageBatch)
	if err != nil {
		common.SysError("voice package invite query failed: " + err.Error())
	}
	for i := range pendingInvites {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		invitePendingVoiceTeamMembers(ctx, &pendingInvites[i])
		cancel()
	}
	now := time.Now().Unix()
	if now-voicePackageLastClaim.Load() < int64(voicePackageClaimEvery/time.Second) {
		return
	}
	voicePackageLastClaim.Store(now)
	unbound, err := model.ListUnboundVoiceTeams(voicePackageBatch)
	if err != nil {
		common.SysError("voice package claim query failed: " + err.Error())
		return
	}
	for i := range unbound {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		err := claimVoiceTeamAccount(ctx, &unbound[i])
		cancel()
		if err != nil {
			common.SysError(fmt.Sprintf("voice package %d could not claim an account: %s", unbound[i].Id, err.Error()))
		}
	}
}
