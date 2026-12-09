package controller

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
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
	Id           int                         `json:"id"`
	Size         int                         `json:"size"`
	Status       string                      `json:"status"`
	IsLeader     bool                        `json:"is_leader"`
	InviteCode   string                      `json:"invite_code,omitempty"`
	Members      []model.VoiceTeamMemberView `json:"members"`
	ShareMoney   float64                     `json:"share_money"`
	ShareQuota   int                         `json:"share_quota"`
	CloneSlots   int                         `json:"clone_slots"`
	Chars        int                         `json:"chars"`
	Dedicated    bool                        `json:"dedicated"`
	Refunded     bool                        `json:"refunded"`
	FormDeadline int64                       `json:"form_deadline"`
	StartTime    int64                       `json:"start_time"`
	EndTime      int64                       `json:"end_time"`
	CreatedAt    int64                       `json:"created_at"`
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
	// The link only matters while seats are open, and only to people inside.
	if team.Status == model.VoiceTeamStatusForming && membership != nil && membership.RefundedAt == 0 {
		view.InviteCode = team.InviteCode
	}
	return view, nil
}

// GetVoicePackage shows what is on sale and the caller's own teams.
func GetVoicePackage(c *gin.Context) {
	userId := c.GetInt("id")
	setting := operation_setting.GetVoicePackageSetting()
	response := gin.H{
		"on_sale":     false,
		"clone_slots": setting.CloneSlots,
		"chars":       setting.Chars,
		"max_ops":     setting.MaxOps,
		"form_hours":  setting.FormHours,
		"max_size":    model.VoiceTeamMaxSize,
	}
	if plan, err := model.VoicePackagePlan(); err == nil {
		options := make([]gin.H, 0, model.VoiceTeamMaxSize)
		for size := 1; size <= model.VoiceTeamMaxSize; size++ {
			money, quota, err := model.VoiceTeamShare(plan, size)
			if err != nil {
				continue
			}
			options = append(options, gin.H{
				"size":        size,
				"share_money": money,
				"share_quota": quota,
				"clone_slots": model.VoiceTeamSlots(size),
				"chars":       setting.Chars / size,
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
		Size int `json:"size"`
	}
	if err := common.DecodeJson(c.Request.Body, &request); err != nil {
		common.ApiError(c, common.NewMessage("Invalid request"))
		return
	}
	userId := c.GetInt("id")
	team, charges, err := model.CreateVoiceTeam(userId, request.Size)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	finishVoiceTeamPurchase(team, charges)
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
	members, err := model.ListVoiceTeamMembers(team, userId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	joined := false
	for _, member := range members {
		joined = joined || member.IsSelf
	}
	common.ApiSuccess(c, gin.H{
		"size":          team.Size,
		"status":        team.Status,
		"members":       members,
		"joined":        joined,
		"share_money":   team.ShareMoney,
		"share_quota":   team.ShareQuota,
		"clone_slots":   team.CloneSlotsPerMember(),
		"chars":         team.CharsPerMember(),
		"form_deadline": team.FormDeadline,
	})
}

// JoinVoicePackageTeam pays one share of an open team.
func JoinVoicePackageTeam(c *gin.Context) {
	userId := c.GetInt("id")
	team, charges, err := model.JoinVoiceTeam(userId, c.Param("code"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	finishVoiceTeamPurchase(team, charges)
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
	team, charges, err := model.UpgradeVoiceTeamToSolo(userId, teamId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	finishVoiceTeamPurchase(team, charges)
	respondVoiceTeam(c, team, userId)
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
		members, err := model.ListVoiceTeamMembers(&teams[i], 0)
		if err != nil {
			common.ApiError(c, err)
			return
		}
		items = append(items, gin.H{"team": teams[i], "members": members})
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

// finishVoiceTeamPurchase does what follows a committed purchase: balances,
// logs, and, once the package runs, an account of its own.
func finishVoiceTeamPurchase(team *model.VoiceTeam, charges []model.VoiceTeamCharge) {
	model.SettleVoiceTeamCharges(charges, team.Size)
	if team.Status != model.VoiceTeamStatusActive {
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
	body, err := common.Marshal(map[string]string{"team": team.PlacementName()})
	if err != nil {
		return err
	}
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodPost, path, body, "application/json")
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("adapter answered %d", status)
	}
	if out == nil {
		return nil
	}
	return common.Unmarshal(payload, out)
}

// claimVoiceTeamAccount binds a spare account to a running package. With no
// spare left the package stays unbound and its speech and clone operations fail
// closed until an account is available; they never fall back to the public pool.
func claimVoiceTeamAccount(ctx context.Context, team *model.VoiceTeam) error {
	var claimed struct {
		KeyId *string `json:"key_id"`
	}
	if err := voicePackageAdapterPost(ctx, "/v1/official-accounts/claim", team, &claimed); err != nil {
		return err
	}
	if claimed.KeyId == nil || *claimed.KeyId == "" {
		return nil
	}
	return model.SetVoiceTeamKeyId(team.Id, *claimed.KeyId)
}

// settleEndedVoiceTeam returns an ended package's account to the pool and
// stows the clones its members no longer have room for. Their recordings
// stay, so any of them can be restored later.
func settleEndedVoiceTeam(ctx context.Context, team *model.VoiceTeam) error {
	if team.KeyId != "" {
		if err := voicePackageAdapterPost(ctx, "/v1/official-accounts/release", team, nil); err != nil {
			return err
		}
	}
	memberIds, err := model.VoiceTeamMemberIds(team.Id)
	if err != nil {
		return err
	}
	officialCloneMu.Lock()
	defer officialCloneMu.Unlock()
	now := common.GetTimestamp()
	for _, userId := range memberIds {
		limit := model.OfficialCloneLimitForUser(userId)
		stowed := 0
		for _, group := range []string{model.ElevenLabsCloneGroup, model.OfficialCloneGroup} {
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

	refunds, settled, err := model.RefundOverdueVoiceTeams(voicePackageBatch)
	model.SettleVoiceTeamCharges(refunds, 0)
	if err != nil {
		common.SysError("voice package refund failed: " + err.Error())
	} else if settled > 0 {
		common.SysLog(fmt.Sprintf("voice packages refunded: teams=%d shares=%d", settled, len(refunds)))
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
