package controller

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relay"
	kitdto "github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/system_setting"

	"github.com/bytedance/gopkg/util/gopool"
	"github.com/gin-gonic/gin"
)

// Official clones are Instant Voice Clones on the shared official account.
// The account caps live voices and monthly creates/recreates, so every create,
// restore and the eviction that makes room for them run one at a time: two
// concurrent requests would otherwise both see the last free slot, or both
// evict a voice for the same slot.
var officialCloneMu sync.Mutex

const (
	maxOfficialCloneNameRunes = 40
	// The multipart envelope around the sample is a few hundred bytes; the
	// slack keeps a sample of exactly 20 MB from tripping the body limit.
	maxOfficialCloneFormBytes = maxVoiceUploadBytes + 1<<20

	officialCloneConsentMessage       = "公开前需要先确认授权：请确认这是你本人的声音，或者你已经获得声音主人的授权，勾选确认后再提交"
	officialCloneSlotsFullMessage     = "官方克隆名额暂时满了（只会收起 7 天没用过的音色）：请过几天再试；这期间先用官方音色（Sarah、Adam、Bella 等）合成，不影响正常使用"
	officialCloneSampleMissingMessage = "这个音色的原始录音已经不在了，没法重新启用：请删掉它，再上传录音重新克隆"
)

// notifyOfficialCloneOwner tells a clone's owner it was stowed or restored,
// through the notify method the owner chose. A failed notice is only logged:
// the stow or restore already happened and must not be reported as failed.
// It is a variable so tests can observe notices without a mail server.
var notifyOfficialCloneOwner = func(userId int, notifyType string, title string, content string) {
	gopool.Go(func() {
		user, err := model.GetUserCache(userId)
		if err != nil {
			common.SysError(fmt.Sprintf("failed to load user %d for voice clone notice: %s", userId, err.Error()))
			return
		}
		if err := service.NotifyUser(user.Id, user.Email, user.GetSetting(), kitdto.NewNotify(notifyType, title, content, nil)); err != nil {
			common.SysError(fmt.Sprintf("failed to send voice clone notice to user %d: %s", userId, err.Error()))
		}
	})
}

type officialCloneQuota struct {
	Provider  string `json:"provider,omitempty"`
	SlotsUsed int    `json:"slots_used"`
	SlotLimit int    `json:"slot_limit"`
	EditsUsed int    `json:"edits_used"`
	EditLimit int    `json:"edit_limit"`
	ResetUnix int64  `json:"reset_unix"`
}

// officialCloneVoice mirrors the object CloneUserVoice returns, plus the
// engine. It is built field by field so the upstream id can never leak.
type officialCloneVoice struct {
	Id          string `json:"id"`
	VoiceId     string `json:"voice_id"`
	VoiceName   string `json:"voice_name"`
	LanguageTag string `json:"language_tag"`
	Gender      string `json:"gender"`
	Accent      string `json:"accent,omitempty"`
	Status      string `json:"status"`
	Visibility  string `json:"visibility"`
	Engine      string `json:"engine"`
	Official    bool   `json:"official"`
	// DefaultSettings is the approved stability / similarity pinned for this
	// clone; see model.SetVoiceTuningDefault.
	DefaultSettings map[string]any `json:"default_settings,omitempty"`
}

func officialCloneView(record *model.UserVoice) officialCloneVoice {
	return officialCloneVoice{
		Id:              record.VoiceId,
		VoiceId:         record.VoiceId,
		VoiceName:       record.VoiceName,
		LanguageTag:     record.LanguageTag,
		Gender:          record.Gender,
		Accent:          record.Accent,
		Status:          record.Status,
		Visibility:      model.NormalizeVoiceVisibility(record.Visibility),
		Engine:          model.VoiceEngineOfficial,
		Official:        true,
		DefaultSettings: model.GetVoiceTuningDefault(record.VoiceId),
	}
}

// appendOfficialClones adds the official clones the caller may see. The
// adapter no longer lists the account's cloned voices, because it cannot tell
// whose private clone each one is.
func appendOfficialClones(catalog voiceCatalogPayload, userId int, isAdmin bool, group string) voiceCatalogPayload {
	records, err := model.ListOfficialClonesVisibleTo(userId, isAdmin, group)
	if err != nil {
		common.SysError("failed to list official clones: " + err.Error())
		return catalog
	}
	for i := range records {
		record := &records[i]
		// The clone card reads labels.language / labels.gender; without them
		// every official clone showed "未知语言".
		labels := map[string]string{}
		if record.LanguageTag != "" {
			labels["language"] = record.LanguageTag
		}
		if record.Gender != "" {
			labels["gender"] = record.Gender
		}
		if record.Accent != "" {
			labels["accent"] = record.Accent
		}
		catalog.Voices = append(catalog.Voices, voiceCatalogItem{
			VoiceId:    record.VoiceId,
			Id:         record.VoiceId,
			Name:       record.VoiceName,
			Labels:     labels,
			Aliases:    []string{},
			Source:     "cloned",
			Status:     record.Status,
			Visibility: model.NormalizeVoiceVisibility(record.Visibility),
			OwnedByMe:  record.UserId == userId,
			CanDelete:  isAdmin || record.UserId == userId,
			Official:   true,
			Engine:     model.VoiceEngineOfficial,
			Locale:     record.LanguageTag,
			Gender:     record.Gender,
			// The picker prefills these so a pinned take plays as approved.
			DefaultSettings: model.GetVoiceTuningDefault(record.VoiceId),
		})
	}
	return catalog
}

func voiceStudioLink() string {
	return strings.TrimRight(system_setting.ServerAddress, "/") + "/voice-studio"
}

func officialCloneEditsExhaustedMessage(resetUnix int64) string {
	when := "下个月 14 号"
	if resetUnix > 0 {
		when = time.Unix(resetUnix, 0).In(time.FixedZone("UTC+8", 8*60*60)).Format("1月2日")
	}
	return fmt.Sprintf("本月官方克隆次数已用完，%s恢复。这期间先用官方音色（Sarah、Adam、Bella 等）合成，克隆等恢复后再做", when)
}

// officialCloneAdapterError turns an adapter failure into the step a user can
// take. The adapter's codes are the contract; anything else falls back to the
// shared voice-message translation.
func officialCloneAdapterError(status int, payload []byte, quota *officialCloneQuota) error {
	var wrapped struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = common.Unmarshal(payload, &wrapped)
	switch wrapped.Error.Code {
	case "slots_full":
		return errors.New(officialCloneSlotsFullMessage)
	case "edits_exhausted":
		var resetUnix int64
		if quota != nil {
			resetUnix = quota.ResetUnix
		}
		return errors.New(officialCloneEditsExhaustedMessage(resetUnix))
	case "sample_missing":
		return errors.New(officialCloneSampleMissingMessage)
	}
	return errors.New(upstreamVoiceMessage(status, payload))
}

// officialCloneQuotaUnavailableMessage is shown when the provider's read side
// stalls. It must say the failure is not the caller's, and name the route that
// still works: the standard engine keeps cloning while keyed reads are down.
const officialCloneQuotaUnavailableMessage = "官方克隆名额这会儿读不出来（官方那边响应慢，不是你操作错了）：等一分钟再点一次「重查名额」。已经用标准引擎克隆过音色的，可以直接在那个音色上点「搬到官方」，不用等名额。"

// officialClonePlacement names the voice package a user's new clones belong
// to, so the adapter puts them on the package's own account. The ordinary route
// never carries package placement, even when the caller is a package member.
func officialClonePlacement(userId int, group string) (string, error) {
	if group != model.ElevenLabsCloneGroup {
		return "", nil
	}
	team, err := model.ActiveVoiceTeamForUser(userId)
	if err != nil {
		return "", errors.New("语音套餐权限读取失败，请稍后再试")
	}
	if team == nil {
		return "", nil
	}
	if team.KeyId == "" {
		return "", errors.New("语音套餐的专属官方账号还没分配好，请稍后再试；现在不会把套餐音色建到公共账号上")
	}
	return team.PlacementName(), nil
}

// officialCloneTeamQuery is the query string that carries the placement.
func officialCloneTeamQuery(team string) string {
	if team == "" {
		return ""
	}
	return "?team=" + url.QueryEscape(team)
}

func fetchOfficialCloneQuota(ctx context.Context, channel *model.Channel, team string) (*officialCloneQuota, error) {
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodGet, "/v1/official-clones/quota"+officialCloneTeamQuery(team), nil, "")
	if err != nil {
		return nil, errors.New(officialCloneQuotaUnavailableMessage)
	}
	if status < 200 || status >= 300 {
		return nil, officialCloneAdapterError(status, payload, nil)
	}
	var quota officialCloneQuota
	if err := common.Unmarshal(payload, &quota); err != nil {
		return nil, errors.New(officialCloneQuotaUnavailableMessage)
	}
	return &quota, nil
}

func upstreamIdOf(record *model.UserVoice) string {
	if record.UpstreamVoiceId != "" {
		return record.UpstreamVoiceId
	}
	return record.VoiceId
}

// reserveOfficialCloneSlot checks the owner's own limits and the account's,
// stowing the longest-idle clones when the account is full. The caller must
// hold officialCloneMu and spend the reservation right away. team is the
// placement the voice will be created with, so the account read here is the
// one that spends the slot.
func reserveOfficialCloneSlot(ctx context.Context, channel *model.Channel, ownerId int, kind string, exempt bool, team string) (*officialCloneQuota, error) {
	now := common.GetTimestamp()
	var packageTeam *model.VoiceTeam
	if team != "" || (channel.Group == model.ElevenLabsCloneGroup && !exempt) {
		var err error
		packageTeam, err = model.ActiveVoiceTeamForUser(ownerId)
		if err != nil {
			return nil, errors.New("语音套餐权限读取失败，请稍后再试")
		}
		if team != "" && (packageTeam == nil || packageTeam.KeyId == "") {
			return nil, errors.New("语音套餐的专属官方账号还没分配好，请稍后再试；现在不会把套餐音色建到公共账号上")
		}
	}
	if channel.Group == model.ElevenLabsCloneGroup && !exempt {
		if packageTeam != nil {
			if kind == model.VoiceCloneOpCreate {
				clones, err := model.CountOfficialClonesForGroup(ownerId, model.ElevenLabsCloneGroup)
				if err != nil {
					return nil, errors.New("11labs 克隆记录读不出来，请稍后再试")
				}
				limit := packageTeam.CloneSlotsPerMember()
				if clones >= int64(limit) {
					return nil, fmt.Errorf("你的语音套餐 11labs 克隆名额是 %d 个，已经用完了：请先删除不用的克隆再试", limit)
				}
			}
		} else {
			entitlement, err := model.GetActiveVoiceEntitlement(ownerId)
			if err != nil {
				return nil, errors.New("11labs 权限读取失败，请稍后再试")
			}
			if entitlement == nil {
				return nil, errors.New("当前账号没有开通 11labs 权限，请联系管理员")
			}
			if kind == model.VoiceCloneOpCreate {
				clones, err := model.CountOfficialClonesForGroup(ownerId, model.ElevenLabsCloneGroup)
				if err != nil {
					return nil, errors.New("11labs 克隆记录读不出来，请稍后再试")
				}
				if clones >= int64(entitlement.CloneSlotLimit) {
					return nil, fmt.Errorf("你的 11labs 克隆名额是 %d 个，已经用完了：请先删除不用的克隆再试", entitlement.CloneSlotLimit)
				}
			}
		}
	}
	if !exempt && (channel.Group != model.ElevenLabsCloneGroup || packageTeam != nil) {
		if kind == model.VoiceCloneOpCreate && channel.Group != model.ElevenLabsCloneGroup {
			clones, err := model.CountOfficialClonesForGroup(ownerId, model.OfficialCloneGroup)
			if err != nil {
				return nil, errors.New("官方克隆记录读不出来，请稍后再试")
			}
			if limit := model.OfficialCloneLimitForUser(ownerId); clones >= int64(limit) {
				return nil, fmt.Errorf("每人最多 %d 个官方克隆（已收起的也算）：请在音色工坊（/voice-studio）先点「收起」或删掉一个不用的官方克隆再试", limit)
			}
		}
		opsGroup := channel.Group
		opsSince := model.OfficialCloneOpsWindowStartForUser(ownerId, now)
		maxOps := model.OfficialCloneMaxOpsForUser(ownerId)
		if channel.Group == model.ElevenLabsCloneGroup && packageTeam != nil {
			opsSince = model.VoicePackageOpsWindowStartForUser(ownerId, now)
			maxOps = model.VoicePackageMaxOpsForUser(ownerId)
		}
		ops, err := model.CountVoiceCloneOpsSince(ownerId, opsGroup, opsSince)
		if err != nil {
			return nil, errors.New("官方克隆记录读不出来，请稍后再试")
		}
		if ops >= maxOps {
			return nil, fmt.Errorf("30 天内最多新建或启用 %d 次官方克隆，你已经用完了：请过几天再试，这期间先用官方音色（Sarah、Adam、Bella 等）合成", maxOps)
		}
	}
	quota, err := fetchOfficialCloneQuota(ctx, channel, team)
	if err != nil {
		return nil, err
	}
	if quota.Provider == "fish" {
		return quota, nil
	}
	if quota.EditsUsed >= quota.EditLimit {
		return nil, errors.New(officialCloneEditsExhaustedMessage(quota.ResetUnix))
	}
	if quota.SlotsUsed < quota.SlotLimit {
		return quota, nil
	}
	if channel.Group == model.ElevenLabsCloneGroup && packageTeam != nil {
		return nil, errors.New(officialCloneSlotsFullMessage)
	}
	need := quota.SlotsUsed - quota.SlotLimit + 1
	candidates, err := model.PickStowableOfficialClones(now-model.OfficialCloneIdleForStow, need)
	if err != nil {
		return nil, errors.New("官方克隆记录读不出来，请稍后再试")
	}
	// Stow nothing unless enough room can be made: evicting someone's voice
	// and then refusing anyway would cost them a restore for no gain.
	if len(candidates) < need {
		return nil, errors.New(officialCloneSlotsFullMessage)
	}
	for i := range candidates {
		if err := stowOfficialClone(ctx, channel, &candidates[i], now); err != nil {
			common.SysError(fmt.Sprintf("failed to stow official clone %s: %s", candidates[i].VoiceId, err.Error()))
			return nil, errors.New("官方克隆名额满了，腾位置时出了点问题，请过几分钟再试")
		}
	}
	return quota, nil
}

// stowOfficialClone deletes a clone upstream while the adapter keeps its
// sample, so its owner can restore it later under the same site id.
func stowOfficialClone(ctx context.Context, channel *model.Channel, record *model.UserVoice, now int64) error {
	if err := stowOfficialCloneRecord(ctx, channel, record, now); err != nil {
		return err
	}
	notifyOfficialCloneOwner(record.UserId, kitdto.NotifyTypeVoiceCloneStowed,
		"你的官方克隆音色被暂时收起了",
		fmt.Sprintf("你的官方克隆「%s」超过 7 天没用，为了给其他人腾出名额，已经暂时收起，录音还在。想再用时，打开音色工坊（%s），在这个音色上点「启用」，大约 10 秒后就能用。", record.VoiceName, voiceStudioLink()),
	)
	return nil
}

// stowOfficialCloneRecord stows without telling the owner, for callers that
// send their own notice.
func stowOfficialCloneRecord(ctx context.Context, channel *model.Channel, record *model.UserVoice, now int64) error {
	if record.Source == model.VoiceSourceDesign {
		// No recording exists, so a stow would destroy the voice for good.
		return errors.New("这个音色是一句话生成的，没有录音样本，不能收起")
	}
	body, err := common.Marshal(map[string]string{"upstream_voice_id": upstreamIdOf(record)})
	if err != nil {
		return err
	}
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/official-clones/"+url.PathEscape(record.VoiceId)+"/stow", body, "application/json")
	if err != nil {
		return err
	}
	if status < 200 || status >= 300 {
		return officialCloneAdapterError(status, payload, nil)
	}
	return model.MarkOfficialCloneStowed(record.Id, now)
}

type officialCloneUpload struct {
	Name        string
	Filename    string
	ContentType string
	Visibility  string
	LanguageTag string
	Gender      string
	Accent      string
	Audio       []byte
	// PromotedFrom names the standard clone this one was rebuilt from.
	PromotedFrom string
}

var officialCloneAudioTypes = map[string]string{
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".m4a":  "audio/mp4",
	".mp4":  "audio/mp4",
	".aac":  "audio/aac",
	".ogg":  "audio/ogg",
	".oga":  "audio/ogg",
	".opus": "audio/opus",
	".flac": "audio/flac",
	".webm": "audio/webm",
}

func readOfficialCloneUpload(c *gin.Context) (*officialCloneUpload, error) {
	if strings.HasPrefix(c.ContentType(), "multipart/form-data") {
		return readMultipartOfficialCloneUpload(c)
	}
	return readRawOfficialCloneUpload(c)
}

func readMultipartOfficialCloneUpload(c *gin.Context) (*officialCloneUpload, error) {
	if err := c.Request.ParseMultipartForm(maxVoiceUploadBytes); err != nil {
		if errors.Is(err, multipart.ErrMessageTooLarge) {
			return nil, errors.New("录音文件超过了大小限制，请换一个 20 MB 以内的录音再上传")
		}
		return nil, officialCloneUploadBodyError(err)
	}
	file, header, err := c.Request.FormFile("file")
	if err != nil {
		return nil, errors.New("请先选择要上传的录音文件")
	}
	defer file.Close()
	if header.Size > maxVoiceUploadBytes {
		return nil, errors.New("录音文件超过了大小限制，请换一个 20 MB 以内的录音再上传")
	}
	audio, err := io.ReadAll(io.LimitReader(file, maxVoiceUploadBytes+1))
	if err != nil {
		return nil, officialCloneUploadBodyError(err)
	}
	filename := officialCloneFilename(header.Filename)
	return validateOfficialCloneUpload(c, &officialCloneUpload{
		Name:        strings.TrimSpace(c.Request.FormValue("name")),
		Filename:    filename,
		ContentType: normalizeOfficialCloneContentType(filename, header.Header.Get("Content-Type")),
		Visibility:  model.NormalizeNewVoiceVisibility(c.Request.FormValue("visibility")),
		LanguageTag: trimVoiceLabel(c.Request.FormValue("language_tag"), 64),
		Gender:      trimVoiceLabel(c.Request.FormValue("gender"), 16),
		Accent:      strings.ToLower(trimVoiceLabel(c.Request.FormValue("accent"), 32)),
		Audio:       audio,
	})
}

// Mobile browsers can fail while constructing a multipart envelope even when
// the selected file itself is readable. The clone page therefore sends the
// sample as the raw request body and keeps its display metadata in the query.
func readRawOfficialCloneUpload(c *gin.Context) (*officialCloneUpload, error) {
	contentType := strings.TrimSpace(c.GetHeader("Content-Type"))
	if !isOfficialCloneAudioContentType(contentType) {
		return nil, errors.New("请先选择要上传的录音文件")
	}
	audio, err := io.ReadAll(io.LimitReader(c.Request.Body, maxVoiceUploadBytes+1))
	if err != nil {
		return nil, officialCloneUploadBodyError(err)
	}
	filename := officialCloneFilename(c.Query("filename"))
	return validateOfficialCloneUpload(c, &officialCloneUpload{
		Name:        strings.TrimSpace(c.Query("name")),
		Filename:    filename,
		ContentType: normalizeOfficialCloneContentType(filename, contentType),
		Visibility:  model.NormalizeNewVoiceVisibility(c.Query("visibility")),
		LanguageTag: trimVoiceLabel(c.Query("language_tag"), 64),
		Gender:      trimVoiceLabel(c.Query("gender"), 16),
		Accent:      strings.ToLower(trimVoiceLabel(c.Query("accent"), 32)),
		Audio:       audio,
	})
}

func validateOfficialCloneUpload(c *gin.Context, upload *officialCloneUpload) (*officialCloneUpload, error) {
	if upload.Name == "" {
		return nil, errors.New("请先给音色起个名字")
	}
	if len([]rune(upload.Name)) > maxOfficialCloneNameRunes {
		return nil, fmt.Errorf("音色名字最多 %d 个字，请改短一点", maxOfficialCloneNameRunes)
	}
	if upload.Visibility == model.VoiceVisibilityPublic && !strings.EqualFold(strings.TrimSpace(c.Request.FormValue("consent")), "true") {
		return nil, errors.New(officialCloneConsentMessage)
	}
	if len(upload.Audio) > maxVoiceUploadBytes {
		return nil, errors.New("录音文件超过了大小限制，请换一个 20 MB 以内的录音再上传")
	}
	if len(upload.Audio) == 0 {
		return nil, errors.New("录音文件是空的，请重新选择一段录音")
	}
	return upload, nil
}

func officialCloneFilename(raw string) string {
	filename := filepath.Base(strings.ReplaceAll(raw, "\\", "/"))
	if filename == "" || filename == "." || filename == "/" {
		return "sample"
	}
	return filename
}

func isOfficialCloneAudioContentType(contentType string) bool {
	return strings.HasPrefix(contentType, "audio/") || contentType == "application/octet-stream"
}

func normalizeOfficialCloneContentType(filename, contentType string) string {
	contentType = strings.TrimSpace(contentType)
	// Browsers often send recordings as application/octet-stream; the
	// extension is a better guess at what the adapter will receive. Go's own
	// MIME table has no audio types and slim images ship no mime.types, so
	// the common recording formats are listed here.
	if contentType == "" || strings.HasPrefix(contentType, "application/octet-stream") {
		ext := strings.ToLower(filepath.Ext(filename))
		if guessed, ok := officialCloneAudioTypes[ext]; ok {
			contentType = guessed
		} else if guessed := mime.TypeByExtension(ext); guessed != "" {
			contentType = guessed
		}
	}
	if contentType == "" {
		return "application/octet-stream"
	}
	return contentType
}

func officialCloneUploadBodyError(err error) error {
	var sizeError *http.MaxBytesError
	if errors.As(err, &sizeError) {
		return errors.New("录音文件超过了大小限制，请换一个 20 MB 以内的录音再上传")
	}
	common.SysError(fmt.Sprintf("failed to read official clone upload: %s", err.Error()))
	return errors.New("录音上传不完整，请重新选择文件后再试")
}

// trimVoiceLabel keeps display metadata from carrying control characters or
// an unbounded string into the voices table.
func trimVoiceLabel(raw string, limit int) string {
	value := strings.TrimSpace(raw)
	if value == "" {
		return ""
	}
	cleaned := make([]rune, 0, len([]rune(value)))
	for _, char := range value {
		if char >= 32 && char != 127 {
			cleaned = append(cleaned, char)
		}
	}
	if len(cleaned) > limit {
		cleaned = cleaned[:limit]
	}
	return strings.TrimSpace(string(cleaned))
}

// createOfficialClone reserves room, clones upstream and records ownership.
// Adapter calls ignore the caller hanging up: a clone created upstream but not
// recorded here would be an unowned voice anyone could use by id.
func createOfficialClone(ctx context.Context, channel *model.Channel, userId int, isAdmin bool, upload *officialCloneUpload) (*model.UserVoice, error) {
	ctx = context.WithoutCancel(ctx)
	officialCloneMu.Lock()
	defer officialCloneMu.Unlock()

	team, err := officialClonePlacement(userId, channel.Group)
	if err != nil {
		return nil, err
	}
	quota, err := reserveOfficialCloneSlot(ctx, channel, userId, model.VoiceCloneOpCreate, isAdmin, team)
	if err != nil {
		return nil, err
	}
	query := url.Values{}
	if team != "" {
		query.Set("team", team)
	}
	query.Set("name", upload.Name)
	query.Set("filename", upload.Filename)
	// Labels travel to the adapter so it can attach them upstream after the
	// clone exists; they are metadata and never shape the cloned voice.
	if upload.LanguageTag != "" {
		query.Set("language", upload.LanguageTag)
	}
	if upload.Gender != "" {
		query.Set("gender", upload.Gender)
	}
	if upload.Accent != "" {
		query.Set("accent", upload.Accent)
	}
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/official-clones?"+query.Encode(), upload.Audio, upload.ContentType)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			// The upstream may have created it anyway. Sending the same sample
			// again spends another monthly edit, so look at the list first.
			return nil, errors.New("克隆超时了：上游可能已经建好了。请先刷新「自定义音色」看看有没有出现，确认没有再用同一段录音重试（重复提交会再占一次名额）")
		}
		return nil, errors.New("克隆提交没成功，请换一段录音再试")
	}
	if status < 200 || status >= 300 {
		return nil, officialCloneAdapterError(status, payload, quota)
	}
	var created struct {
		VoiceId string `json:"voice_id"`
	}
	if err := common.Unmarshal(payload, &created); err != nil || strings.TrimSpace(created.VoiceId) == "" {
		return nil, errors.New("克隆提交后返回异常，请过几分钟到音色列表查看")
	}
	now := common.GetTimestamp()
	record := &model.UserVoice{
		UserId:          userId,
		VoiceId:         created.VoiceId,
		VoiceName:       upload.Name,
		Status:          model.VoiceStatusDone,
		Visibility:      upload.Visibility,
		Engine:          model.VoiceEngineOfficial,
		Group:           channel.Group,
		UpstreamVoiceId: created.VoiceId,
		LanguageTag:     upload.LanguageTag,
		Gender:          upload.Gender,
		Accent:          upload.Accent,
		LastUsedAt:      now,
		PromotedFrom:    upload.PromotedFrom,
	}
	if err := model.CreateOfficialClone(record, now); err != nil {
		common.SysError("failed to record official clone: " + err.Error())
		path := "/v1/official-clones/" + url.PathEscape(created.VoiceId) + "?upstream_voice_id=" + url.QueryEscape(created.VoiceId)
		if status, _, err := voiceAdapterRequest(ctx, channel, http.MethodDelete, path, nil, ""); err != nil || status < 200 || status >= 300 {
			common.SysError("failed to remove unrecorded official clone " + created.VoiceId)
		}
		return nil, errors.New("克隆没保存成功，请重新上传一次")
	}
	return record, nil
}

// restoreOfficialClone recreates a stowed clone from its kept sample. Only an
// explicit request restores: each restore spends the account's monthly budget.
func restoreOfficialClone(ctx context.Context, channel *model.Channel, voiceId string, actorIsAdmin bool) (*model.UserVoice, error) {
	ctx = context.WithoutCancel(ctx)
	officialCloneMu.Lock()
	defer officialCloneMu.Unlock()

	record, err := model.GetUserVoiceByVoiceId(voiceId)
	if err != nil {
		return nil, errors.New("音色记录读不出来，请刷新页面再试")
	}
	if record == nil {
		return nil, errors.New("没有找到要操作的音色，请刷新页面后再试")
	}
	if record.Engine != model.VoiceEngineOfficial {
		return nil, errors.New("只有官方克隆需要启用，这个音色可以直接用")
	}
	if record.Status == model.VoiceStatusDone {
		return nil, errors.New("这个音色已经启用了，可以直接用")
	}
	if record.Status != model.VoiceStatusStowed {
		return nil, errors.New("这个音色现在不能启用，请刷新页面后再试")
	}
	if record.Source == model.VoiceSourceDesign {
		return nil, errors.New("这个音色是一句话生成的，没有录音样本，无法启用；不用了请直接删除它，再重新生成一个")
	}
	voiceGroup := record.Group
	if voiceGroup == "" {
		voiceGroup = model.OfficialCloneGroup
	}
	if voiceGroup != channel.Group {
		return nil, errors.New("This voice belongs to a different official route")
	}
	team, err := officialClonePlacement(record.UserId, channel.Group)
	if err != nil {
		return nil, err
	}
	quota, err := reserveOfficialCloneSlot(ctx, channel, record.UserId, model.VoiceCloneOpRestore, actorIsAdmin, team)
	if err != nil {
		return nil, err
	}
	body, err := common.Marshal(map[string]string{"name": record.VoiceName})
	if err != nil {
		return nil, errors.New("启用没成功，请稍后再试")
	}
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/official-clones/"+url.PathEscape(record.VoiceId)+"/restore"+officialCloneTeamQuery(team), body, "application/json")
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, errors.New("启用超时了：上游可能已经恢复。请先刷新音色列表看看能不能用了，确认没有再来点一次")
		}
		return nil, errors.New("启用没成功，请稍后再试")
	}
	if status < 200 || status >= 300 {
		return nil, officialCloneAdapterError(status, payload, quota)
	}
	var restored struct {
		VoiceId string `json:"voice_id"`
	}
	if err := common.Unmarshal(payload, &restored); err != nil || strings.TrimSpace(restored.VoiceId) == "" {
		return nil, errors.New("启用后返回异常，请过几分钟刷新音色列表查看")
	}
	now := common.GetTimestamp()
	if err := model.MarkOfficialCloneRestored(record, restored.VoiceId, now); err != nil {
		common.SysError(fmt.Sprintf("failed to record restored official clone %s (upstream %s): %s", record.VoiceId, restored.VoiceId, err.Error()))
		return nil, errors.New("启用没保存成功，请刷新页面后再试")
	}
	record.Status = model.VoiceStatusDone
	record.UpstreamVoiceId = restored.VoiceId
	record.LastUsedAt = now
	record.StowedAt = 0
	notifyOfficialCloneOwner(record.UserId, kitdto.NotifyTypeVoiceCloneRestored,
		"你的官方克隆音色已启用",
		fmt.Sprintf("你的官方克隆「%s」已启用，可以用了。用的时候令牌分组要选 语音-官方；管理音色请打开音色工坊（%s）。", record.VoiceName, voiceStudioLink()),
	)
	return record, nil
}

func deleteOfficialUserVoice(c *gin.Context, channel *model.Channel, record *model.UserVoice) {
	officialCloneMu.Lock()
	defer officialCloneMu.Unlock()
	path := "/v1/official-clones/" + url.PathEscape(record.VoiceId) + "?upstream_voice_id=" + url.QueryEscape(upstreamIdOf(record))
	status, payload, err := voiceAdapterRequest(context.WithoutCancel(c.Request.Context()), channel, http.MethodDelete, path, nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "删除没成功，请刷新页面后再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, officialCloneAdapterError(status, payload, nil).Error())
		return
	}
	// The clone's operations stay recorded: deleting and re-creating must not
	// reset the 30-day cap.
	if err := model.DeleteUserVoiceRecord(record.VoiceId); err != nil {
		common.SysError("failed to delete official clone record: " + err.Error())
	}
	common.ApiSuccess(c, nil)
}

// CreateOfficialUserVoice clones the uploaded sample on the official account.
func CreateOfficialUserVoice(c *gin.Context) {
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if !strings.HasPrefix(c.GetHeader("Content-Type"), "multipart/form-data") && !isOfficialCloneAudioContentType(c.GetHeader("Content-Type")) {
		common.ApiErrorMsg(c, "请先选择要上传的录音文件")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxOfficialCloneFormBytes)
	upload, err := readOfficialCloneUpload(c)
	if c.Request.MultipartForm != nil {
		defer func() { _ = c.Request.MultipartForm.RemoveAll() }()
	}
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	record, err := createOfficialClone(c.Request.Context(), channel, c.GetInt("id"), c.GetInt("role") >= common.RoleAdminUser, upload)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	common.ApiSuccess(c, officialCloneView(record))
}

// RestoreUserVoice brings a stowed official clone back for its owner or an
// admin.
func RestoreUserVoice(c *gin.Context) {
	voiceId := strings.TrimSpace(c.Param("id"))
	if voiceId == "" {
		common.ApiErrorMsg(c, "没有找到要操作的音色，请刷新页面后再试")
		return
	}
	if err := authorizeOwnedVoice(c, voiceId); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	record, err := restoreOfficialClone(c.Request.Context(), channel, voiceId, c.GetInt("role") >= common.RoleAdminUser)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	common.ApiSuccess(c, officialCloneView(record))
}

// RenameUserVoice renames an official clone in place. The voice id and the
// saved sample stay the same, so a typo no longer costs a delete plus another
// monthly create.
func RenameUserVoice(c *gin.Context) {
	voiceId := strings.TrimSpace(c.Param("id"))
	if voiceId == "" {
		common.ApiErrorMsg(c, "没有找到要改名的音色，请刷新页面后再试")
		return
	}
	if err := authorizeOwnedVoice(c, voiceId); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	var body struct {
		Name        string  `json:"name"`
		LanguageTag *string `json:"language_tag"`
		Gender      *string `json:"gender"`
		Accent      *string `json:"accent"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "请先给音色起个名字")
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		common.ApiErrorMsg(c, "请先给音色起个名字")
		return
	}
	if len([]rune(name)) > maxOfficialCloneNameRunes {
		common.ApiErrorMsg(c, fmt.Sprintf("音色名字最多 %d 个字，请改短一点", maxOfficialCloneNameRunes))
		return
	}
	record, err := model.GetUserVoiceByVoiceId(voiceId)
	if err != nil {
		common.ApiErrorMsg(c, "音色记录读不出来，请刷新页面再试")
		return
	}
	if record == nil || record.Engine != model.VoiceEngineOfficial {
		common.ApiErrorMsg(c, "只有官方克隆可以改名；标准引擎的音色请重新克隆一个")
		return
	}
	if record.Status == model.VoiceStatusStowed {
		common.ApiErrorMsg(c, "这个音色已经收起了，先点「启用」恢复，再改名")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	payload, err := common.Marshal(map[string]string{
		"upstream_voice_id": upstreamIdOf(record),
		"name":              name,
	})
	if err != nil {
		common.ApiErrorMsg(c, "改名没成功，请稍后再试")
		return
	}
	status, response, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, "/v1/official-clones/"+url.PathEscape(record.VoiceId)+"/rename", payload, "application/json")
	if err != nil {
		common.ApiErrorMsg(c, "改名没成功，请稍后再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, officialCloneAdapterError(status, response, nil).Error())
		return
	}
	if err := model.RenameOfficialClone(record.Id, name); err != nil {
		common.SysError("failed to record renamed official clone: " + err.Error())
		common.ApiErrorMsg(c, "改名成功了，但记录没存下来，请刷新页面看看")
		return
	}
	record.VoiceName = name
	// 语言、性别、口音只影响列表里的展示和筛选，不参与 TTS 请求，所以直接
	// 存本站记录即可，不需要再走一次上游。
	if body.LanguageTag != nil || body.Gender != nil || body.Accent != nil {
		languageTag := record.LanguageTag
		gender := record.Gender
		accent := record.Accent
		if body.LanguageTag != nil {
			languageTag = trimVoiceLabel(*body.LanguageTag, 64)
		}
		if body.Gender != nil {
			gender = trimVoiceLabel(*body.Gender, 16)
		}
		if body.Accent != nil {
			accent = strings.ToLower(trimVoiceLabel(*body.Accent, 32))
		}
		if err := model.UpdateOfficialCloneLabels(record.Id, languageTag, gender, accent); err != nil {
			common.SysError("failed to update official clone labels: " + err.Error())
			common.ApiErrorMsg(c, "名字改好了，但语言/性别标签没存下来，请刷新页面再试")
			return
		}
		record.LanguageTag = languageTag
		record.Gender = gender
		record.Accent = accent
	}
	common.ApiSuccess(c, officialCloneView(record))
}

// StowUserVoice puts an official clone away and frees its site slot. The
// sample stays on disk, so Enable brings it back; deleting was the only way to
// make room and it destroyed the recording.
func StowUserVoice(c *gin.Context) {
	voiceId := strings.TrimSpace(c.Param("id"))
	if voiceId == "" {
		common.ApiErrorMsg(c, "没有找到要收起的音色，请刷新页面后再试")
		return
	}
	if err := authorizeOwnedVoice(c, voiceId); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	record, err := model.GetUserVoiceByVoiceId(voiceId)
	if err != nil {
		common.ApiErrorMsg(c, "音色记录读不出来，请刷新页面再试")
		return
	}
	if record == nil || record.Engine != model.VoiceEngineOfficial {
		common.ApiErrorMsg(c, "只有官方克隆可以收起；标准引擎的音色不占官方名额")
		return
	}
	if record.Status == model.VoiceStatusStowed {
		common.ApiErrorMsg(c, "这个音色已经收起了，点「启用」就能恢复")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if err := stowOfficialCloneForUser(c.Request.Context(), channel, record, common.GetTimestamp()); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	record.Status = model.VoiceStatusStowed
	common.ApiSuccess(c, officialCloneView(record))
}

// stowOfficialCloneForUser is the user-initiated stow: same upstream call as
// the automatic eviction, without the "someone else needed the slot" notice.
func stowOfficialCloneForUser(ctx context.Context, channel *model.Channel, record *model.UserVoice, now int64) error {
	if record.Source == model.VoiceSourceDesign {
		return errors.New("这个音色是一句话生成的，没有录音样本，收起后没法恢复；不用了请直接删除它")
	}
	body, err := common.Marshal(map[string]string{"upstream_voice_id": upstreamIdOf(record)})
	if err != nil {
		return errors.New("收起没成功，请稍后再试")
	}
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodPost, "/v1/official-clones/"+url.PathEscape(record.VoiceId)+"/stow", body, "application/json")
	if err != nil {
		return errors.New("收起没成功，请稍后再试")
	}
	if status < 200 || status >= 300 {
		return officialCloneAdapterError(status, payload, nil)
	}
	if err := model.MarkOfficialCloneStowed(record.Id, now); err != nil {
		common.SysError("failed to record stowed official clone: " + err.Error())
		return errors.New("收起成功了，但记录没存下来，请刷新页面看看")
	}
	return nil
}

// GetOfficialCloneQuota reports the account's room and the caller's own usage
// so the studio can show what is left before the user uploads.
func GetOfficialCloneQuota(c *gin.Context) {
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	userId := c.GetInt("id")
	team, err := officialClonePlacement(userId, channel.Group)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	quota, err := fetchOfficialCloneQuota(c.Request.Context(), channel, team)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	var clones int64
	var opsSince int64
	var maxClones int
	var maxOps int64
	if channel.Group == model.ElevenLabsCloneGroup {
		clones, err = model.CountOfficialClonesForGroup(userId, model.ElevenLabsCloneGroup)
		opsSince = model.VoicePackageOpsWindowStartForUser(userId, common.GetTimestamp())
		maxClones = model.VoicePackageCloneLimitForUser(userId)
		maxOps = model.VoicePackageMaxOpsForUser(userId)
	} else {
		clones, err = model.CountOfficialClonesForGroup(userId, model.OfficialCloneGroup)
		opsSince = model.OfficialCloneOpsWindowStartForUser(userId, common.GetTimestamp())
		maxClones = model.OfficialCloneLimitForUser(userId)
		maxOps = model.OfficialCloneMaxOpsForUser(userId)
	}
	if err != nil {
		common.ApiErrorMsg(c, "官方克隆记录读不出来，请稍后再试")
		return
	}
	ops, err := model.CountVoiceCloneOpsSince(userId, channel.Group, opsSince)
	if err != nil {
		common.ApiErrorMsg(c, "官方克隆记录读不出来，请稍后再试")
		return
	}
	common.ApiSuccess(c, gin.H{
		"account": quota,
		"user": gin.H{
			"clones":     clones,
			"max_clones": maxClones,
			"ops_30d":    ops,
			"max_ops":    maxOps,
		},
	})
}

// GetAdminOfficialCloneOverview shows how the shared accounts' clone capacity
// is being spent: who owns clones, which are stowed, and which will be stowed
// within the next day. Voice slots and monthly edits are account-wide and
// shared by every user, so the operator needs one place to see the pressure
// before callers start hitting slots_full or edits_exhausted.
func GetAdminOfficialCloneOverview(c *gin.Context) {
	voices, err := model.ListAllOfficialClones()
	if err != nil {
		common.ApiErrorMsg(c, "官方克隆记录读不出来，请稍后再试")
		return
	}
	now := common.GetTimestamp()
	type ownerRow struct {
		UserId       int    `json:"user_id"`
		Username     string `json:"username"`
		Total        int    `json:"total"`
		Active       int    `json:"active"`
		Stowed       int    `json:"stowed"`
		LastActiveAt int64  `json:"last_active_at"`
		Limit        int    `json:"limit"`
	}
	type nearStowRow struct {
		VoiceId      string `json:"voice_id"`
		VoiceName    string `json:"voice_name"`
		UserId       int    `json:"user_id"`
		Username     string `json:"username"`
		LastActiveAt int64  `json:"last_active_at"`
		StowAt       int64  `json:"stow_at"`
	}
	usernames := map[int]string{}
	nameOf := func(userId int) string {
		if name, ok := usernames[userId]; ok {
			return name
		}
		name, err := model.GetUsernameById(userId, true)
		if err != nil || name == "" {
			name = fmt.Sprintf("#%d", userId)
		}
		usernames[userId] = name
		return name
	}
	owners := map[int]*ownerRow{}
	active, stowed := 0, 0
	near := make([]nearStowRow, 0, 8)
	for _, voice := range voices {
		lastActive := voice.LastUsedAt
		if lastActive == 0 {
			lastActive = voice.CreatedAt
		}
		row := owners[voice.UserId]
		if row == nil {
			row = &ownerRow{
				UserId:   voice.UserId,
				Username: nameOf(voice.UserId),
				Limit:    model.OfficialCloneLimitForUser(voice.UserId),
			}
			owners[voice.UserId] = row
		}
		row.Total++
		if lastActive > row.LastActiveAt {
			row.LastActiveAt = lastActive
		}
		if voice.Status == model.VoiceStatusStowed {
			row.Stowed++
			stowed++
			continue
		}
		row.Active++
		active++
		if stowAt := lastActive + model.OfficialCloneIdleForStow; stowAt-now <= 24*60*60 {
			near = append(near, nearStowRow{
				VoiceId:      voice.VoiceId,
				VoiceName:    voice.VoiceName,
				UserId:       voice.UserId,
				Username:     nameOf(voice.UserId),
				LastActiveAt: lastActive,
				StowAt:       stowAt,
			})
		}
	}
	list := make([]*ownerRow, 0, len(owners))
	for _, row := range owners {
		list = append(list, row)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Total != list[j].Total {
			return list[i].Total > list[j].Total
		}
		return list[i].LastActiveAt > list[j].LastActiveAt
	})
	sort.Slice(near, func(i, j int) bool { return near[i].StowAt < near[j].StowAt })
	common.ApiSuccess(c, gin.H{
		"totals": gin.H{
			"all":    len(voices),
			"active": active,
			"stowed": stowed,
			"owners": len(owners),
		},
		"limits": gin.H{
			"per_user":        model.OfficialCloneMaxPerUser,
			"per_user_legacy": model.OfficialCloneMaxPerLegacyUser,
			"legacy_cutoff":   model.OfficialCloneLegacyCutoff,
			"ops_30d":         model.OfficialCloneMaxOps,
			"idle_seconds":    model.OfficialCloneIdleForStow,
		},
		"users":     list,
		"near_stow": near,
	})
}

// promoteOfficialSampleText is spoken by the voice the caller already has to
// produce the sample an official clone needs. The site never stored the
// original recording of a standard clone, so this synthetic sample is the only
// way to rebuild one: plain prose, no bracket tags, long enough for the
// provider's ~30 s minimum.
const promoteOfficialSampleText = "这段话是用来给你做音色样本的，内容不用在意，听清楚就好。" +
	"窗外有一点风，房间里很安静，我慢慢把这几句话说完。" +
	"声音的高低和快慢我都会稍微变一变，这样录下来的样本才够完整。" +
	"如果听到这里，说明刚才那一段已经足够长了，接下来就可以拿它去做新的音色。"

// synthesizePromoteSample speaks the sample text with an existing (third-party)
// voice. It deliberately asks for the third-party route: the official engine
// does not know these voices, and this step must not spend official credits.
func synthesizePromoteSample(ctx context.Context, channel *model.Channel, voiceId string) ([]byte, error) {
	body, err := common.Marshal(map[string]any{
		"model": "eleven-v3",
		"input": promoteOfficialSampleText,
		"voice": voiceId,
	})
	if err != nil {
		return nil, errors.New("样本生成失败，请稍后再试")
	}
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/audio/speech", bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("样本生成失败，请稍后再试")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	req.Header.Set("X-TTS-Route", "vibi")
	resp, err := voiceProxyClient.Do(req)
	if err != nil {
		return nil, errors.New("样本生成没成功，请稍后再试")
	}
	defer service.CloseResponseBodyGracefully(resp)
	audio, err := io.ReadAll(io.LimitReader(resp.Body, maxVoiceUploadBytes+1))
	if err != nil {
		return nil, errors.New("样本生成没成功，请稍后再试")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errors.New("样本生成没成功，请稍后再试：这个音色现在可能合成不了，先在工坊里试听一下")
	}
	if len(audio) == 0 || len(audio) > maxVoiceUploadBytes {
		return nil, errors.New("样本生成后是空的，请稍后再试")
	}
	return audio, nil
}

// PromoteUserVoiceToOfficial rebuilds one of the caller's standard clones on
// the official account, so it can be used in the 语音-官方 group and take audio
// tags without asking the user to record again. The sample is synthesized with
// the voice they already have, which makes this a second-generation clone: the
// timbre carries over, fine detail does not. Slot and monthly budgets follow
// the same rules as a normal official clone.
func PromoteUserVoiceToOfficial(c *gin.Context) {
	record, err := model.GetUserVoiceByVoiceId(strings.TrimSpace(c.Param("id")))
	if err != nil {
		common.ApiErrorMsg(c, "音色记录读不出来，请刷新页面再试")
		return
	}
	if record == nil {
		common.ApiErrorMsg(c, "没有找到这个音色，请刷新页面后再试")
		return
	}
	userId := c.GetInt("id")
	isAdmin := c.GetInt("role") >= common.RoleAdminUser
	if record.UserId != userId && !isAdmin {
		common.ApiErrorMsg(c, "只有音色的创建者本人可以把它搬到官方")
		return
	}
	if record.Engine == model.VoiceEngineOfficial {
		common.ApiErrorMsg(c, "这个音色已经是官方克隆了，直接在「语音-官方」分组里用就行")
		return
	}
	if record.Status != "" && record.Status != "done" {
		common.ApiErrorMsg(c, "这个音色还在处理中，等它完成后再搬到官方")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	existing, err := model.FindOfficialPromotion(record.UserId, record.VoiceId, promotedCloneName(record))
	if err != nil {
		common.ApiErrorMsg(c, "音色记录读不出来，请刷新页面再试")
		return
	}
	if existing != nil {
		common.ApiErrorMsg(c, fmt.Sprintf("这个音色已经搬过了，官方那份叫「%s」：在「语音-官方」分组里直接用它就行，不用再搬一次", existing.VoiceName))
		return
	}
	created, err := promoteStandardClone(c.Request.Context(), channel, record, isAdmin)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	common.ApiSuccess(c, created)
}

// promotedCloneName is the name 搬到官方 gives the official copy.
func promotedCloneName(record *model.UserVoice) string {
	name := strings.TrimSpace(voiceTruncateText(record.VoiceName, maxOfficialCloneNameRunes-1))
	if name == "" {
		name = "我的音色"
	}
	return name
}

// promoteStandardClone synthesizes a sample with the standard clone and
// clones it on the official account. The caller decides whether an earlier
// copy should be reused.
func promoteStandardClone(ctx context.Context, channel *model.Channel, record *model.UserVoice, isAdmin bool) (*model.UserVoice, error) {
	audio, err := synthesizePromoteSample(ctx, channel, record.VoiceId)
	if err != nil {
		return nil, err
	}
	return createOfficialClone(ctx, channel, record.UserId, isAdmin, &officialCloneUpload{
		Name:        promotedCloneName(record),
		Filename:    "sample.mp3",
		ContentType: "audio/mpeg",
		// 搬到官方只是换个地方用，不等于同意公开：公开要另外走带授权的流程。
		Visibility:   model.VoiceVisibilityPrivate,
		Audio:        audio,
		PromotedFrom: record.VoiceId,
	})
}

// promoteLocks serializes promotions of one source clone. A client that times
// out during the ~25 s promotion usually retries at once; without the lock the
// retry would build a second official copy and spend another monthly create.
var promoteLocks sync.Map

// promoteCloneForOfficial is installed as relay.PromoteCloneForOfficial: a
// speech request in 语音-官方 that names the caller's own standard clone moves
// it to the official account (or reuses the copy made earlier) and continues.
// The work ignores the caller hanging up, so a client timeout still leaves a
// finished official copy for the retry to use.
func promoteCloneForOfficial(ctx context.Context, channelId int, source *model.UserVoice, isAdmin bool) (*model.UserVoice, error) {
	ctx = context.WithoutCancel(ctx)
	lock, _ := promoteLocks.LoadOrStore(source.VoiceId, &sync.Mutex{})
	lock.(*sync.Mutex).Lock()
	defer lock.(*sync.Mutex).Unlock()

	existing, err := model.FindOfficialPromotion(source.UserId, source.VoiceId, promotedCloneName(source))
	if err != nil {
		return nil, errors.New("音色记录读不出来，请稍后再试")
	}
	if existing != nil {
		return existing, nil
	}
	channel, err := model.CacheGetChannel(channelId)
	if err != nil || channel == nil {
		return nil, errors.New("语音渠道读不出来，请稍后再试")
	}
	created, err := promoteStandardClone(ctx, channel, source, isAdmin)
	if err != nil {
		return nil, err
	}
	common.SysLog(fmt.Sprintf("auto-promoted standard clone %s of user %d to official clone %s", source.VoiceId, source.UserId, created.VoiceId))
	return created, nil
}

func init() {
	relay.PromoteCloneForOfficial = promoteCloneForOfficial
}
