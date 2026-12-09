package model

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

// Cloned voices are either public (the whole site may use them, the original
// behaviour) or private (only the owner may see and synthesize with them).
const (
	VoiceVisibilityPublic  = "public"
	VoiceVisibilityPrivate = "private"
)

// Where a voice came from. A "sample" voice was cloned from a recording the
// site keeps, so it can be rebuilt after a stow; a "design" voice was
// generated from one sentence and has no recording, so it must never be
// auto-stowed and cannot be restored once removed.
const (
	VoiceSourceSample = "sample"
	VoiceSourceDesign = "design"
)

// Which engine speaks a clone. Rows written before the site switched to the
// official account carry no engine at all; they belong to the retired MiniMax
// line, so every picker drops them (VoiceEngineRetired). A clone created today
// is written as VoiceEngineStandard and is never mixed up with those rows.
const (
	VoiceEngineStandard = "standard"
	VoiceEngineRetired  = "retired"
)

// speakableStandardCloneSQL matches a third-party clone that may still speak:
// a new row (VoiceEngineStandard) or an old one written before Engine existed.
// The empty-engine branch stays so a row created by an older release, or by a
// process that has not restarted, is still usable; retired rows are excluded.
const speakableStandardCloneSQL = "(engine IS NULL OR engine = '' OR engine = '" + VoiceEngineStandard + "')"

var (
	ErrNoUsableUserClone  = errors.New("还没有可用的克隆音色：请打开「音色工坊」页面，上传一段录音完成克隆，等列表里显示「已完成」后再用")
	ErrUserVoiceForbidden = errors.New("这个音色是别人克隆的，只有本人能用：请换成你自己克隆的音色，或者选一个公开音色")
	ErrUserVoiceNotReady  = errors.New("这个音色还在处理中：请打开「音色工坊」页面，等列表里显示「已完成」后再用")
	ErrUserVoiceRetired   = errors.New("这个音色是早期（MiniMax）版本留下的，已经全面下架，不能再合成：请在音色列表里换一个音色")
)

// UserVoice records who cloned a voice. The upstream voice library is shared by
// the whole relay (one Vibi account), so ownership decides who may retry or
// delete a cloned voice; visibility decides whether other users may use it at
// all. Rows created before the Visibility column existed default to public.
//
// Engine is VoiceEngineStandard for a third-party (Vibi/MiniMax) clone,
// VoiceEngineOfficial for a clone on the official account, and
// VoiceEngineRetired for the MiniMax-era rows the site no longer sells. An
// official clone keeps VoiceId forever while its upstream id changes on every
// restore, so UpstreamVoiceId is never serialized: it is an account-internal
// id and handing it out would let callers skip the site id.
type UserVoice struct {
	Id          int    `json:"id" gorm:"primaryKey"`
	UserId      int    `json:"user_id" gorm:"index;not null"`
	VoiceId     string `json:"voice_id" gorm:"type:varchar(64);uniqueIndex;not null"`
	VoiceName   string `json:"voice_name" gorm:"type:varchar(128)"`
	LanguageTag string `json:"language_tag" gorm:"type:varchar(64)"`
	Gender      string `json:"gender" gorm:"type:varchar(16)"`
	// Accent is the optional voice label ElevenLabs stores for official
	// clones (american, british, ...). It is metadata only: it does not
	// change how the cloned voice sounds.
	Accent     string `json:"accent,omitempty" gorm:"type:varchar(32)"`
	Status     string `json:"status" gorm:"type:varchar(32)"`
	Visibility string `json:"visibility" gorm:"type:varchar(16);not null;default:public"`
	CreatedAt  int64  `json:"created_at" gorm:"autoCreateTime"`
	Engine     string `json:"engine,omitempty" gorm:"type:varchar(16);not null;default:''"`
	// Group separates clones made on the private 11labs account from the
	// shared official/Fish account. Empty is the legacy official group.
	Group string `json:"group,omitempty" gorm:"type:varchar(64);column:voice_group;default:''"`
	// Source: sample (uploaded recording, restorable) or design (one-sentence
	// generation, no recording). Empty on old rows means sample.
	Source          string `json:"source,omitempty" gorm:"type:varchar(16);not null;default:'sample'"`
	UpstreamVoiceId string `json:"-" gorm:"type:varchar(64);index"`
	LastUsedAt      int64  `json:"last_used_at,omitempty" gorm:"not null;default:0"`
	StowedAt        int64  `json:"stowed_at,omitempty" gorm:"not null;default:0"`
	// PromotedFrom is the standard clone an official clone was rebuilt from
	// (搬到官方). It lets a later request reuse that official clone instead of
	// spending another monthly create on the same voice.
	PromotedFrom string `json:"promoted_from,omitempty" gorm:"type:varchar(64);index;not null;default:''"`
}

// NormalizeVoiceVisibility maps arbitrary client input onto a stored value.
// Anything unrecognised stays public, which is also the pre-existing behaviour.
func NormalizeVoiceVisibility(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), VoiceVisibilityPrivate) {
		return VoiceVisibilityPrivate
	}
	return VoiceVisibilityPublic
}

// NormalizeNewVoiceVisibility applies the clone-time default: a new voice is
// private unless the caller explicitly asked for public.
func NormalizeNewVoiceVisibility(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), VoiceVisibilityPublic) {
		return VoiceVisibilityPublic
	}
	return VoiceVisibilityPrivate
}

// VoiceVisibleTo reports whether the caller may see and use a cloned voice.
// Voices without an ownership record (presets or clones made outside the site)
// stay visible to everyone; private clones are limited to their owner and admins.
func VoiceVisibleTo(userId int, voiceId string, isAdmin bool) (bool, error) {
	record, err := GetUserVoiceBySpeechId(voiceId)
	if err != nil {
		return false, err
	}
	if record == nil {
		return true, nil
	}
	if NormalizeVoiceVisibility(record.Visibility) != VoiceVisibilityPrivate {
		return true, nil
	}
	return isAdmin || record.UserId == userId, nil
}

func (UserVoice) TableName() string {
	return "user_voices"
}

func CreateUserVoice(voice *UserVoice) error {
	return DB.Create(voice).Error
}

func GetUserVoiceByVoiceId(voiceId string) (*UserVoice, error) {
	var voice UserVoice
	err := DB.Where("voice_id = ?", voiceId).First(&voice).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &voice, nil
}

// GetUserVoiceByName finds one of the caller's own finished clones by the name
// they gave it. Every voice list the site shows is keyed by name, so a beginner
// copies the name into the request and the upstream answers "A voice with
// voice_id 'Krueger' was not found"; the relay uses this lookup to send the id
// instead of failing the request. Matching is case-insensitive because typing
// the name is already a guess.
func GetUserVoiceByName(userId int, name string) (*UserVoice, error) {
	return GetUserVoiceByNameForGroup(userId, name, "")
}

// GetUserVoiceByNameForGroup is GetUserVoiceByName for a caller whose token
// group is known. After 搬到官方 the standard clone and its official copy share
// one name, so the clone that can actually speak in that group wins: the
// official copy in 语音-官方, the standard one everywhere else.
func GetUserVoiceByNameForGroup(userId int, name string, group string) (*UserVoice, error) {
	group = NormalizeVoiceGroup(group)
	name = strings.TrimSpace(name)
	if name == "" || userId <= 0 {
		return nil, nil
	}
	officialRank, standardRank := "1", "0"
	if IsOfficialVoiceGroup(group) {
		officialRank, standardRank = "0", "1"
	}
	var voice UserVoice
	query := DB.Where("user_id = ? AND lower(voice_name) = lower(?) AND (status IS NULL OR status = '' OR status = ?)",
		userId, name, "done")
	if group == ElevenLabsCloneGroup {
		query = query.Where("engine <> ? OR voice_group = ?", VoiceEngineOfficial, ElevenLabsCloneGroup)
	} else if group == OfficialCloneGroup {
		query = query.Where("engine <> ? OR voice_group IN ?", VoiceEngineOfficial, []string{"", OfficialCloneGroup})
	}
	err := query.Order("CASE WHEN engine = '" + VoiceEngineOfficial + "' THEN " + officialRank + " ELSE " + standardRank + " END, created_at DESC, id DESC").
		First(&voice).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &voice, nil
}

// GetPreferredUserVoice returns the user's newest finished clone, which is what
// the "my-clone" voice alias resolves to. Voices still processing are skipped
// so an older working clone keeps serving until the new one is ready. Official
// clones are skipped too: outside the official group they cannot synthesize,
// so the alias keeps meaning the third-party clone it always meant there.
// Retired MiniMax-era rows are skipped as well, otherwise the alias would
// point at a voice every picker has dropped.
func GetPreferredUserVoice(userId int) (*UserVoice, error) {
	var voice UserVoice
	err := DB.Where("user_id = ? AND status = ? AND "+speakableStandardCloneSQL, userId, "done").
		Order("created_at DESC, id DESC").
		First(&voice).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &voice, nil
}

// ListUsableVoiceNames returns a few finished voices the caller can actually
// use in the selected group. Support errors use it to offer a concrete next
// step instead of only telling the caller to refresh the catalog.
func ListUsableVoiceNames(userId int, group string, limit int) ([]string, error) {
	group = NormalizeVoiceGroup(group)
	if userId <= 0 || limit <= 0 {
		return nil, nil
	}
	query := DB.Model(&UserVoice{}).
		Where("user_id = ? AND status = ? AND voice_name <> ''", userId, VoiceStatusDone)
	if group == ElevenLabsCloneGroup {
		query = query.Where("engine = ? AND voice_group = ?", VoiceEngineOfficial, ElevenLabsCloneGroup)
	} else if group == OfficialCloneGroup {
		query = query.Where("engine = ? AND voice_group IN ?", VoiceEngineOfficial, []string{"", OfficialCloneGroup})
	} else {
		query = query.Where("engine <> ? AND (engine <> ? OR promoted_from <> '')", VoiceEngineRetired, VoiceEngineOfficial)
	}
	var names []string
	err := query.Order("last_used_at DESC, id DESC").Limit(limit).Pluck("voice_name", &names).Error
	return names, err
}

// ResolveUserVoiceForSpeech applies the same alias and ownership rules to
// synchronous audio and owned asynchronous speech jobs. It returns a bare ID;
// transport-specific tuning must not participate in the ownership lookup.
// Callers without a token group (asynchronous jobs) cannot reach the official
// account, so official clones are refused there.
func ResolveUserVoiceForSpeech(userId int, voiceId string, isAdmin bool) (string, error) {
	_, upstream, err := ResolveUserVoiceForGroup(userId, voiceId, isAdmin, "")
	return upstream, err
}

// ResolveUserVoiceForGroup is ResolveUserVoiceForSpeech for a caller whose
// token group is known. It returns the id the caller may see and the id the
// adapter must receive; they differ only for restored official clones, whose
// upstream id must stay out of anything sent back to the caller.
func ResolveUserVoiceForGroup(userId int, voiceId string, isAdmin bool, group string) (string, string, error) {
	group = NormalizeVoiceGroup(group)
	if DB == nil {
		return "", "", errors.New("voice ownership storage is unavailable")
	}
	voiceId, _, _ = strings.Cut(strings.TrimSpace(voiceId), "~s~")
	var record *UserVoice
	var err error
	if strings.EqualFold(voiceId, "my-clone") {
		if IsOfficialVoiceGroup(group) {
			record, err = preferredOfficialCloneForAlias(userId, group)
		} else {
			record, err = GetPreferredUserVoice(userId)
			if err == nil && record == nil {
				return "", "", ErrNoUsableUserClone
			}
		}
	} else if voiceId != "" {
		// Look up by upstream id as well: a caller who learned an official
		// clone's raw upstream id must still pass the private/public check.
		record, err = GetUserVoiceBySpeechId(voiceId)
	}
	if err != nil {
		return "", "", err
	}
	if record == nil {
		return voiceId, voiceId, nil
	}
	if record.Engine == VoiceEngineRetired {
		return "", "", ErrUserVoiceRetired
	}
	if NormalizeVoiceVisibility(record.Visibility) == VoiceVisibilityPrivate && !isAdmin && record.UserId != userId {
		return "", "", ErrUserVoiceForbidden
	}
	if record.Engine == VoiceEngineOfficial {
		// An official copy made by 搬到官方 cannot speak outside 语音-官方,
		// but the standard clone it came from can. Use that instead of making
		// the user go back and pick the other entry with the same name.
		if !IsOfficialVoiceGroup(group) && record.PromotedFrom != "" {
			source, err := GetUserVoiceByVoiceId(record.PromotedFrom)
			if err == nil && source != nil && source.Engine != VoiceEngineOfficial &&
				(source.Status == "" || source.Status == VoiceStatusDone) &&
				(isAdmin || source.UserId == userId) {
				return source.VoiceId, source.VoiceId, nil
			}
		}
		upstream, err := resolveOfficialCloneForSpeech(record, userId, group)
		if err != nil {
			return "", "", err
		}
		return record.VoiceId, upstream, nil
	}
	if record.Status != "" && record.Status != "done" {
		return "", "", ErrUserVoiceNotReady
	}
	return record.VoiceId, record.VoiceId, nil
}

func UpdateUserVoiceStatus(voiceId string, status string) error {
	return DB.Model(&UserVoice{}).Where("voice_id = ?", voiceId).Update("status", status).Error
}

func UpdateUserVoiceVisibility(voiceId string, visibility string) error {
	return DB.Model(&UserVoice{}).Where("voice_id = ?", voiceId).
		Update("visibility", NormalizeVoiceVisibility(visibility)).Error
}

func DeleteUserVoiceRecord(voiceId string) error {
	return DB.Where("voice_id = ?", voiceId).Delete(&UserVoice{}).Error
}

// voiceTuningOptionPrefix names the per-voice approved tuning kept in the
// option map. An administrator stores it when the take a customer signed off
// must be the one every caller hears, instead of asking each caller to move
// the sliders to match.
const voiceTuningOptionPrefix = "VoiceTuning:"

// SetVoiceTuningDefault stores the approved stability / similarity for one
// voice. Only the two settings the official engine renders personality with
// are accepted; everything else is left to the caller.
func SetVoiceTuningDefault(voiceId string, settings map[string]any) error {
	voiceId = strings.TrimSpace(voiceId)
	if voiceId == "" {
		return errors.New("voice id is empty")
	}
	clean := make(map[string]any, len(settings))
	for key, value := range settings {
		switch key {
		case "stability", "similarity_boost":
		default:
			return fmt.Errorf("unsupported voice tuning key: %s", key)
		}
		var number float64
		switch typed := value.(type) {
		case float64:
			number = typed
		case int:
			number = float64(typed)
		default:
			return fmt.Errorf("%s must be a number", key)
		}
		if number < 0 || number > 1 {
			return fmt.Errorf("%s must be between 0 and 1", key)
		}
		clean[key] = number
	}
	if len(clean) == 0 {
		return errors.New("voice tuning is empty")
	}
	encoded, err := common.Marshal(clean)
	if err != nil {
		return err
	}
	common.OptionMapRWMutex.Lock()
	if common.OptionMap == nil {
		common.OptionMap = map[string]string{}
	}
	common.OptionMapRWMutex.Unlock()
	return UpdateOption(voiceTuningOptionPrefix+voiceId, string(encoded))
}

// GetVoiceTuningDefault returns the approved tuning for a voice, if any.
func GetVoiceTuningDefault(voiceId string) map[string]any {
	voiceId = strings.TrimSpace(voiceId)
	if voiceId == "" {
		return nil
	}
	common.OptionMapRWMutex.RLock()
	raw := common.OptionMap[voiceTuningOptionPrefix+voiceId]
	common.OptionMapRWMutex.RUnlock()
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var settings map[string]any
	if err := common.UnmarshalJsonStr(raw, &settings); err != nil || len(settings) == 0 {
		return nil
	}
	return settings
}

// voiceIdCandidatePattern keeps the near-miss lookup to strings that could be
// a site id at all; anything else is passed to the provider unchanged.
var voiceIdCandidatePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{10,64}$`)

// FindVoiceIdNearMiss returns the public site voice whose id differs from the
// caller's by at most two characters. Ids are copied by hand, and a dropped
// pair of characters otherwise travels all the way to the provider, which can
// only answer "not found" without naming the id the caller meant.
func FindVoiceIdNearMiss(voiceId string) (string, bool) {
	if DB == nil || !voiceIdCandidatePattern.MatchString(voiceId) {
		return "", false
	}
	prefix := voiceId
	if len(prefix) > 6 {
		prefix = prefix[:6]
	}
	var ids []string
	if err := DB.Model(&UserVoice{}).
		Where("voice_id LIKE ? AND visibility = ?", prefix+"%", VoiceVisibilityPublic).
		Limit(50).Pluck("voice_id", &ids).Error; err != nil {
		return "", false
	}
	for _, candidate := range ids {
		if candidate == voiceId {
			continue
		}
		if len(candidate)-len(voiceId) > 2 || len(voiceId)-len(candidate) > 2 {
			continue
		}
		if editDistanceAtMost(candidate, voiceId, 2) {
			return candidate, true
		}
	}
	return "", false
}

// editDistanceAtMost reports whether a and b are within maxEdits substitutions,
// insertions or deletions. It exits as soon as a row exceeds the budget, so a
// long unrelated id costs almost nothing.
func editDistanceAtMost(a, b string, maxEdits int) bool {
	if a == b {
		return true
	}
	if len(a) < len(b) {
		a, b = b, a
	}
	if len(a)-len(b) > maxEdits {
		return false
	}
	previous := make([]int, len(b)+1)
	current := make([]int, len(b)+1)
	for j := range previous {
		previous[j] = j
	}
	for i := 1; i <= len(a); i++ {
		current[0] = i
		best := current[0]
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			current[j] = min(previous[j]+1, current[j-1]+1, previous[j-1]+cost)
			if current[j] < best {
				best = current[j]
			}
		}
		if best > maxEdits {
			return false
		}
		copy(previous, current)
	}
	return previous[len(b)] <= maxEdits
}
