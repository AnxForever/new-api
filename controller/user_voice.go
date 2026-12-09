package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// The voice-cloning endpoints proxy to the speech adapter. Clones and their
// samples only ever transit this process; the adapter keeps the provider key.
const maxVoiceUploadBytes = 20 << 20

var voiceProxyClient = &http.Client{
	Timeout:       90 * time.Second,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
}

type voiceCatalogItem struct {
	VoiceId     string            `json:"voice_id"`
	Name        string            `json:"name"`
	Description string            `json:"description,omitempty"`
	PreviewUrl  string            `json:"preview_url,omitempty"`
	Labels      map[string]string `json:"labels"`
	Aliases     []string          `json:"aliases"`
	Source      string            `json:"source"`
	Status      string            `json:"status"`
	Visibility  string            `json:"visibility,omitempty"`
	OwnedByMe   bool              `json:"owned_by_me"`
	CanDelete   bool              `json:"can_delete"`
	// Provider and Official come from the voice adapter: allowlisted
	// ElevenLabs premade voices synthesize on the official engine and
	// support audio tags, so the studio can badge them.
	Provider string `json:"provider,omitempty"`
	Official bool   `json:"official,omitempty"`
	// Engine is "official" for site users' clones on the official account;
	// MiniMax clones and adapter voices leave it empty.
	Engine string `json:"engine,omitempty"`
	// Id, Locale and Gender are the OpenAI-shaped spellings some third-party
	// clients read instead of voice_id/labels. Operit's picker drops every
	// entry without an `id` and then shows the whole endpoint as empty.
	Id     string `json:"id,omitempty"`
	Locale string `json:"locale,omitempty"`
	Gender string `json:"gender,omitempty"`
	// DefaultSettings is the tuning an administrator pinned for this voice.
	// The picker applies it when the voice is selected, so the take that was
	// signed off is what a user hears without moving any slider.
	DefaultSettings map[string]any `json:"default_settings,omitempty"`
	// VerificationRequired means the upstream refused this voice until its
	// owner completes voice verification on elevenlabs.io. Nothing on this
	// side can clear it, so the picker says so instead of letting the user
	// retry a voice that will keep failing.
	VerificationRequired bool `json:"verification_required,omitempty"`
}

type voiceCatalogPayload struct {
	Voices               []voiceCatalogItem `json:"voices"`
	DefaultVoiceId       string             `json:"default_voice_id"`
	ClonedError          string             `json:"cloned_error,omitempty"`
	OfficialProvider     string             `json:"official_provider,omitempty"`
	OfficialCapabilities map[string]bool    `json:"official_capabilities,omitempty"`
	// VerificationRequired lists the voice ids the adapter has seen refused
	// for verification, including clones it does not list (those come from
	// this database, so the per-item flag cannot reach them). The values are
	// when the refusal was seen, in epoch seconds with a fraction; anything
	// narrower rejects every flagged payload outright and takes the whole
	// catalog down with it.
	VerificationRequired map[string]float64 `json:"verification_required,omitempty"`
}

type upstreamVoice struct {
	Id          string `json:"id"`
	VoiceId     string `json:"voice_id"`
	VoiceName   string `json:"voice_name"`
	LanguageTag string `json:"language_tag"`
	Gender      string `json:"gender"`
	Status      string `json:"status"`
}

// voiceGroupAllowed combines normal selectable groups with the private,
// account-granted 11labs entitlement or a running voice package.
func voiceGroupAllowed(userId int, userGroup, requested string) bool {
	if requested == model.ElevenLabsCloneGroup {
		if team, err := model.ActiveVoiceTeamForUser(userId); err == nil && team != nil {
			return true
		}
		entitlement, err := model.GetActiveVoiceEntitlement(userId)
		return err == nil && entitlement != nil
	}
	_, ok := service.GetUserUsableGroups(userGroup)[requested]
	return ok
}

// resolveVoiceChannel finds the channel that serves the requested speech model
// so voice management talks to the same adapter that synthesizes the audio.
func resolveVoiceChannel(c *gin.Context, modelName string) (*model.Channel, error) {
	if strings.TrimSpace(modelName) == "" {
		return nil, errors.New("请先选择一个语音模型")
	}
	group := model.NormalizeVoiceGroup(c.GetString("group"))
	if requested := c.Query("group"); requested != "" && requested != "auto" {
		requested = model.NormalizeVoiceGroup(requested)
		userCache, err := model.GetUserCache(c.GetInt("id"))
		if err == nil {
			if voiceGroupAllowed(c.GetInt("id"), userCache.Group, requested) {
				group = requested
			}
		}
	}
	voiceFilter := []dto.ChannelFilter{{Kind: dto.FilterRequestPath, RequestPath: "/v1/audio/speech"}}
	channel, err := model.GetChannel(group, modelName, 0, voiceFilter)
	if err != nil {
		return nil, fmt.Errorf("查询语音渠道失败: %w", err)
	}
	if channel == nil || channel.Status != common.ChannelStatusEnabled {
		// Sites that split groups by purpose keep the speech models in their own
		// group while users default to a chat group, so the session group often
		// has no voice channel even though the user may use the voice group.
		if userCache, cacheErr := model.GetUserCache(c.GetInt("id")); cacheErr == nil {
			usable := service.GetUserUsableGroups(userCache.Group)
			candidates := make([]string, 0, len(usable))
			for name := range usable {
				if name != group {
					candidates = append(candidates, name)
				}
			}
			sort.Strings(candidates)
			for _, name := range candidates {
				candidate, channelErr := model.GetChannel(name, modelName, 0, voiceFilter)
				if channelErr != nil || candidate == nil || candidate.Status != common.ChannelStatusEnabled {
					continue
				}
				channel = candidate
				break
			}
		}
	}
	if channel == nil || channel.Status != common.ChannelStatusEnabled {
		return nil, errors.New("这个语音模型现在不可用，请换一个语音模型再试")
	}
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	parsed, err := url.Parse(baseURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, errors.New("语音服务暂时不可用，请稍后再试")
	}
	keys := channel.GetKeys()
	if len(keys) == 0 {
		return nil, errors.New("语音服务暂时不可用，请稍后再试")
	}
	return channel, nil
}

func voiceAdapterRequest(ctx context.Context, channel *model.Channel, method string, path string, body []byte, contentType string) (int, []byte, error) {
	if method != http.MethodGet {
		// Whatever the write did, the shared voice listings may now be out of
		// date; clear them once the adapter has answered.
		defer invalidateVoiceCatalogCache()
	}
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	req, err := http.NewRequestWithContext(ctx, method, baseURL+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", contentType)
	}
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	req.Header.Set("Accept", "application/json")
	resp, err := voiceProxyClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer service.CloseResponseBodyGracefully(resp)
	payload, err := io.ReadAll(io.LimitReader(resp.Body, voiceAdapterResponseLimit(path)))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	return resp.StatusCode, payload, nil
}

// voiceAdapterResponseLimit is the most bytes this proxy will read back.
//
// Voice Design and Remix answer with up to three base64-encoded audio takes in
// one JSON object — measured 421 KB at 32 kbps, 1.0 MB at 64 kbps and 1.85 MB
// at 128 kbps — so the 1 MiB default silently cut the body in half and left the
// caller with a JSON parse error instead of previews. Everything else the
// adapter returns is small metadata and keeps the tight cap.
func voiceAdapterResponseLimit(path string) int64 {
	if strings.HasPrefix(path, "/v1/text-to-voice/") {
		return 8 << 20
	}
	return 1 << 20
}

func upstreamVoiceMessage(status int, payload []byte) string {
	var wrapped struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
		Detail  string          `json:"detail"`
	}
	if err := common.Unmarshal(payload, &wrapped); err == nil {
		candidates := make([]string, 0, 4)
		// The adapter uses both shapes: {"error":{"message":...}} for upstream
		// API failures and {"error":"provider_under_maintenance","message":...}
		// for its own maintenance switch. Read the readable text first so the
		// machine code never wins over a sentence meant for a person.
		if len(wrapped.Error) > 0 {
			var object struct {
				Message string `json:"message"`
			}
			if json.Unmarshal(wrapped.Error, &object) == nil {
				candidates = append(candidates, object.Message)
			}
		}
		candidates = append(candidates, wrapped.Message, wrapped.Detail)
		if len(wrapped.Error) > 0 {
			var code string
			if json.Unmarshal(wrapped.Error, &code) == nil {
				candidates = append(candidates, code)
			}
		}
		for _, message := range candidates {
			if strings.TrimSpace(message) != "" {
				return translateVoiceUpstreamMessage(message, status)
			}
		}
	}
	text := strings.TrimSpace(string(payload))
	if text == "" {
		return fmt.Sprintf("语音服务暂时出错（HTTP %d），请稍后再试", status)
	}
	return translateVoiceUpstreamMessage(text, status)
}

// voiceGoneUpstream reports whether the adapter's error says the voice does not
// exist there. Deleting such a voice is still a successful delete from the
// caller's point of view: the requested end state (no such voice, no such row)
// already holds, and the site record that named it must go too.
func voiceGoneUpstream(payload []byte) bool {
	text := strings.ToLower(string(payload))
	for _, marker := range []string{
		"voice was not found",
		"voice not found",
		"voice_not_found",
		"unknown voice",
		"voice does not exist",
	} {
		if strings.Contains(text, marker) {
			return true
		}
	}
	return false
}

// translateVoiceUpstreamMessage rewrites the voice adapter's own error text into
// the step a site user can take. The adapter speaks to developers ("voice was
// not found", "invalid api key"), so passing it through unchanged leaves a
// beginner with nothing to act on. Anything that is not a known case and not
// already Chinese is replaced by a short generic line rather than surfacing
// upstream internals.
func translateVoiceUpstreamMessage(message string, status int) string {
	trimmed := strings.TrimSpace(message)
	text := strings.ToLower(trimmed)
	switch {
	case strings.Contains(text, "voice was not found"), strings.Contains(text, "voice not found"):
		return "这个音色在你的账号里找不到，可能已被删除或不属于你。请打开「音色工坊」，在音色列表里重新选一个再点生成；刚克隆的音色要等列表里显示「已完成」才可以用"
	case strings.Contains(text, "该音色不可由当前账号使用"), strings.Contains(text, "voice is private"), strings.Contains(text, "not allowed to use"):
		return "这个音色是别人克隆的，只有本人能用。请换成你自己克隆的音色，或者选一个公开音色"
	case strings.Contains(text, "speed must be between"):
		return "语速只能填 0.5 到 2.0 之间的数字（1 是正常速度）"
	case strings.Contains(text, "still processing"), strings.Contains(text, "is processing"), strings.Contains(text, "not ready"):
		return "这个音色还在处理中，请等音色列表里显示「已完成」后再试"
	case strings.Contains(text, "duration"):
		return "录音时长不合适，请换一段 10 秒到 5 分钟的录音再上传"
	case strings.Contains(text, "format") && strings.Contains(text, "support"), strings.Contains(text, "unsupported audio"):
		return "录音格式不支持，请换成 MP3、WAV 或 M4A 再上传"
	case strings.Contains(text, "too large"), strings.Contains(text, "file too big"), strings.Contains(text, "size limit"):
		return "录音文件超过了大小限制，请换一个 20 MB 以内的录音再上传"
	case strings.Contains(text, "quota"), strings.Contains(text, "insufficient balance"):
		return "额度不够用了，请到「钱包」页面充值后再试"
	case strings.Contains(text, "rate limit"), strings.Contains(text, "too many requests"):
		return "操作太频繁了，请等几分钟再试"
	case strings.Contains(text, "voice changer") && (strings.Contains(text, "unavailable") || strings.Contains(text, "maintenance") || strings.Contains(text, "disabled")):
		return "变声功能暂时不可用，请稍后再试"
	case strings.Contains(text, "provider_under_maintenance"), strings.Contains(text, "temporarily unavailable"), strings.Contains(text, "under maintenance"):
		return "这个语音功能暂时不可用，请稍后再试"
	case strings.Contains(text, "timeout"), strings.Contains(text, "timed out"):
		return "语音服务响应太慢，请稍后再试"
	}
	if voiceHasHan(trimmed) {
		return voiceTruncateText(trimmed, 200)
	}
	return fmt.Sprintf("语音服务暂时出错（HTTP %d），请稍后再试", status)
}

func voiceHasHan(text string) bool {
	for _, r := range text {
		if r >= 0x4E00 && r <= 0x9FFF {
			return true
		}
	}
	return false
}

func voiceTruncateText(text string, max int) string {
	runes := []rune(text)
	if len(runes) <= max {
		return text
	}
	return string(runes[:max]) + "…"
}

// GetUserVoiceLibrary proxies the upstream voice libraries (ElevenLabs
// premade/shared and the MiniMax system voices) so the studio can offer voices
// beyond the curated presets. It talks to the same adapter as the catalog, so
// no provider key is exposed to the browser.
func GetUserVoiceLibrary(c *gin.Context) {
	source := strings.TrimSpace(c.Query("source"))
	if source != "default" && source != "shared" && source != "minimax" && source != "capcut" {
		common.ApiErrorMsg(c, "不支持这种音色库")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	query := url.Values{}
	query.Set("source", source)
	for _, key := range []string{"search", "page", "page_size", "gender", "language"} {
		if value := strings.TrimSpace(c.Query(key)); value != "" {
			query.Set(key, value)
		}
	}
	status, payload, err := cachedVoiceAdapterGet(c.Request.Context(), channel, "/v1/voices/library?"+query.Encode())
	if err != nil {
		common.ApiErrorMsg(c, "音色库暂时打不开，请稍后再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}
	var library map[string]any
	if err := common.Unmarshal(payload, &library); err != nil {
		common.ApiErrorMsg(c, "音色库返回的数据看不懂，请刷新页面再试")
		return
	}
	library = filterLibraryForGroup(library, effectiveVoiceGroup(c))
	common.ApiSuccess(c, library)
}

// GetUserVoicePreview streams a protected library preview. CapCut samples need
// the account key; Fish previews are a short synthesis cached by the adapter.
func GetUserVoicePreview(c *gin.Context) {
	source := strings.TrimSpace(c.Query("source"))
	if source != "capcut" && source != "fish" {
		common.ApiErrorMsg(c, "这个音色不能试听")
		return
	}
	voiceID := strings.TrimSpace(c.Query("voice_id"))
	if voiceID == "" || len(voiceID) > 64 || strings.ContainsAny(voiceID, "/?#") {
		common.ApiErrorMsg(c, "这个音色不存在或已经不能用了，请刷新音色列表重新选")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	path := "/v1/voices/preview?source=" + url.QueryEscape(source) + "&voice_id=" + url.QueryEscape(voiceID)
	if source == "fish" {
		path += "&model=" + url.QueryEscape(c.Query("model"))
		path += "&language=" + url.QueryEscape(c.Query("language"))
	}
	streamVoiceAdapterFile(c, channel, path)
}

// streamVoiceAdapterFile relays a binary adapter response without buffering it
// in memory.
func streamVoiceAdapterFile(c *gin.Context, channel *model.Channel, path string) {
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodGet, baseURL+path, nil)
	if err != nil {
		common.ApiErrorMsg(c, "语音服务没有响应，请稍后再试")
		return
	}
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	resp, err := voiceProxyClient.Do(req)
	if err != nil {
		common.ApiErrorMsg(c, "试听音频加载失败，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		payload, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		common.ApiErrorMsg(c, upstreamVoiceMessage(resp.StatusCode, payload))
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "audio/mpeg"
	}
	c.Header("Content-Type", contentType)
	c.Header("Cache-Control", "private, max-age=3600")
	c.Status(http.StatusOK)
	_, _ = io.Copy(c.Writer, resp.Body)
}

func GetUserVoices(c *gin.Context) {
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	status, payload, err := cachedVoiceAdapterGet(c.Request.Context(), channel, "/v1/voices")
	if err != nil {
		common.ApiErrorMsg(c, "音色列表暂时加载不出来，请刷新页面再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}
	var catalog voiceCatalogPayload
	if err := common.Unmarshal(payload, &catalog); err != nil {
		common.ApiErrorMsg(c, "这个语音模型暂不支持音色管理")
		return
	}
	if catalog.Voices == nil {
		catalog.Voices = []voiceCatalogItem{}
	}

	catalog = filterVisibleVoices(catalog, c.GetInt("id"), c.GetInt("role") >= common.RoleAdminUser)
	// The picker must not offer a voice the caller's group cannot synthesize;
	// resolveVoiceChannel already honoured ?group=, so filter by that group.
	group := effectiveVoiceGroup(c)
	catalog = filterCatalogForGroup(catalog, group)
	// Official clones only synthesize in the official and smart groups. Listing
	// them under 语音-第三方 offers a voice that is guaranteed to fail at
	// generation time.
	if model.IsOfficialVoiceGroup(group) {
		catalog = appendOfficialClones(catalog, c.GetInt("id"), c.GetInt("role") >= common.RoleAdminUser, group)
	}
	// Clones come from this database, so the adapter's per-item flag cannot
	// reach them; the id map it also reports covers them here.
	catalog = normalizeCatalogItems(catalog)

	common.ApiSuccess(c, catalog)
}

// filterVisibleVoices drops other users' private clones from an adapter
// catalog. The adapter reaches one shared upstream account, so every site user
// would otherwise see every clone's id.
func filterVisibleVoices(catalog voiceCatalogPayload, userId int, isAdmin bool) voiceCatalogPayload {
	visible := make([]voiceCatalogItem, 0, len(catalog.Voices))
	for i := range catalog.Voices {
		item := catalog.Voices[i]
		if item.Source == "cloned" {
			owned, err := model.GetUserVoiceBySpeechId(item.VoiceId)
			if err != nil {
				continue
			}
			// Official clones are listed from the site's own records by
			// appendOfficialClones; an adapter entry for one would carry the
			// upstream id, which must never reach a client.
			if owned != nil && owned.Engine == model.VoiceEngineOfficial {
				continue
			}
			// The MiniMax-era clones are still readable on the shared
			// upstream account, so the adapter keeps advertising them. They
			// belong to a product the site no longer sells, and advertising
			// them leaves users on a voice that cannot synthesize.
			if owned != nil && owned.Engine == model.VoiceEngineRetired {
				continue
			}
			if owned != nil {
				item.OwnedByMe = owned.UserId == userId
				item.Visibility = model.NormalizeVoiceVisibility(owned.Visibility)
				if item.Status != "" && item.Status != owned.Status {
					_ = model.UpdateUserVoiceStatus(item.VoiceId, item.Status)
				}
				// 私有音色只出现在创建者（和管理员）的列表里。
				if item.Visibility == model.VoiceVisibilityPrivate && !item.OwnedByMe && !isAdmin {
					continue
				}
			} else {
				// 没有归属记录的克隆只可能来自已经停售的上游账号（站点外克隆
				// 的时代已经结束），列出来等于给用户一堆点了就报错的音色。
				continue
			}
			item.CanDelete = isAdmin || item.OwnedByMe
		}
		// Mirror the keys the studio's own renderer skips, so an OpenAI-shaped
		// client gets an id even when the adapter only sent voice_id/labels.
		if item.Id == "" {
			item.Id = item.VoiceId
		}
		if item.Locale == "" {
			item.Locale = item.Labels["language"]
		}
		if item.Gender == "" {
			item.Gender = item.Labels["gender"]
		}
		visible = append(visible, item)
	}
	catalog.Voices = visible
	return catalog
}

// voiceCatalogFallbackModels are tried in order when an API-key client asks
// for the voice list without naming a model. OpenAI-compatible clients such as
// Operit call a bare GET /v1/voices as part of a three-step discovery
// (/v1/audio/voices, /v1/voices, /voices) and drop the whole picker when every
// step fails. Naming a default here keeps that picker usable; the first model
// that resolves to an enabled channel wins.
var voiceCatalogFallbackModels = []string{"eleven-v4", "eleven-v3", "eleven_multilingual_v2", "tts-1"}

// GetAPIVoiceCatalog lists the voices an API-key client may synthesize with.
// The speech error text tells clients to fetch GET /v1/voices; before this
// route existed that advice named an endpoint only the adapter served, so a
// client stuck on a bad voice id had no way to discover a working one.
// Clients that omit ?model= fall back to the first model their group can use,
// because a 400 here leaves them with no voice list at all.
func GetAPIVoiceCatalog(c *gin.Context) {
	modelName := strings.TrimSpace(c.Query("model"))
	user, err := model.GetUserCache(c.GetInt("id"))
	if err != nil || user == nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": gin.H{"message": "读取用户分组失败", "type": "api_error"}})
		return
	}
	// resolveVoiceChannel reads the group and role from the session context;
	// a token-authenticated caller has only the token. An explicit token group
	// wins, matching channel selection for speech requests.
	group := user.Group
	if tokenId := c.GetInt("token_id"); tokenId > 0 {
		if token, err := model.GetTokenById(tokenId); err == nil && token != nil &&
			token.UserId == c.GetInt("id") && token.Group != "" && token.Group != "auto" {
			group = token.Group
		}
	}
	c.Set("group", group)
	c.Set("role", user.Role)
	candidates := []string{modelName}
	if modelName == "" {
		candidates = voiceCatalogFallbackModels
	}
	catalog, failure, ok := fetchVoiceCatalog(c, candidates)
	if !ok {
		c.JSON(failure.status, gin.H{"error": gin.H{"message": failure.message, "type": failure.kind}})
		return
	}
	catalog = filterVisibleVoices(catalog, c.GetInt("id"), user.Role >= common.RoleAdminUser)
	// The official group only synthesizes voices from the official account, so
	// advertising the third-party presets to it turns the picker into a list of
	// requests that are guaranteed to fail. Keep an item when the adapter marks
	// it official; fall back to the adapter's own "not from this route" flag.
	catalog = filterCatalogForGroup(catalog, group)
	// Only the official group can synthesize official clones, so listing them
	// to a third-party-group client would only produce failing requests.
	if model.IsOfficialVoiceGroup(group) {
		catalog = appendOfficialClones(catalog, c.GetInt("id"), user.Role >= common.RoleAdminUser, group)
	}
	// fetchVoiceCatalog normalises before the clones are merged, so redo it
	// here: the clones come from this database and only the adapter's id map
	// can say one of them needs verification upstream.
	catalog = normalizeCatalogItems(catalog)
	c.JSON(http.StatusOK, catalog)
}

// voiceCatalogFailure is the response body for a catalog request that found no
// channel or no usable listing, so the handler decides once how to report it.
type voiceCatalogFailure struct {
	status  int
	message string
	kind    string
}

// fetchVoiceCatalog asks the adapter for its voice list, trying each candidate
// model in turn. Models are interchangeable for this call — they all reach the
// same adapter — so a candidate that has no channel is not an error as long as
// a later one works. The boolean is false when every candidate failed.
func fetchVoiceCatalog(c *gin.Context, candidates []string) (voiceCatalogPayload, voiceCatalogFailure, bool) {
	var resolveErr error
	var lastStatus int
	var lastBody []byte
	for _, candidate := range candidates {
		channel, err := resolveVoiceChannel(c, candidate)
		if err != nil {
			resolveErr = err
			continue
		}
		resolveErr = nil
		status, payload, err := cachedVoiceAdapterGet(c.Request.Context(), channel, "/v1/voices")
		if err != nil {
			lastStatus, lastBody = 0, nil
			continue
		}
		if status < 200 || status >= 300 {
			lastStatus, lastBody = status, payload
			continue
		}
		var catalog voiceCatalogPayload
		if err := common.Unmarshal(payload, &catalog); err != nil {
			continue
		}
		catalog = normalizeCatalogItems(catalog)
		return catalog, voiceCatalogFailure{}, true
	}
	if resolveErr != nil {
		return voiceCatalogPayload{}, voiceCatalogFailure{
			status:  http.StatusBadRequest,
			message: resolveErr.Error(),
			kind:    "invalid_request_error",
		}, false
	}
	if lastStatus != 0 {
		return voiceCatalogPayload{}, voiceCatalogFailure{
			status:  http.StatusBadGateway,
			message: upstreamVoiceMessage(lastStatus, lastBody),
			kind:    "api_error",
		}, false
	}
	return voiceCatalogPayload{}, voiceCatalogFailure{
		status:  http.StatusBadGateway,
		message: "当前语音渠道不支持音色列表",
		kind:    "api_error",
	}, false
}

// normalizeCatalogItems guarantees a JSON array (not null) and mirrors the
// OpenAI-shaped keys some clients read instead of voice_id.
func normalizeCatalogItems(catalog voiceCatalogPayload) voiceCatalogPayload {
	if catalog.Voices == nil {
		catalog.Voices = []voiceCatalogItem{}
	}
	for i := range catalog.Voices {
		if catalog.Voices[i].Id == "" {
			catalog.Voices[i].Id = catalog.Voices[i].VoiceId
		}
		if _, flagged := catalog.VerificationRequired[catalog.Voices[i].VoiceId]; flagged {
			catalog.Voices[i].VerificationRequired = true
		}
	}
	return catalog
}

// filterCatalogForGroup narrows an adapter catalog to the voices the caller's
// group can actually synthesize. The adapter filters by its own caller group,
// but New API reaches it with the channel key, so that filter never fires and
// the official group receives the third-party presets too.
//
// Only the third-party group lists everything: the Vibi route mirrors the
// ElevenLabs library, so an official premade id speaks there as well. Every
// other group — the official group, a membership group, anything that falls
// back to the official channel — is served by the official engine, which
// rejects anything the official account does not own.
func filterCatalogForGroup(catalog voiceCatalogPayload, group string) voiceCatalogPayload {
	group = model.NormalizeVoiceGroup(group)
	if group == "" {
		return catalog
	}
	kept := make([]voiceCatalogItem, 0, len(catalog.Voices))
	keptIDs := make(map[string]struct{}, len(catalog.Voices))
	for _, item := range catalog.Voices {
		if !item.Official {
			continue
		}
		kept = append(kept, item)
		keptIDs[item.VoiceId] = struct{}{}
	}
	catalog.Voices = kept
	if _, ok := keptIDs[catalog.DefaultVoiceId]; !ok {
		catalog.DefaultVoiceId = ""
	}
	return catalog
}

func filterLibraryForGroup(library map[string]any, group string) map[string]any {
	group = model.NormalizeVoiceGroup(group)
	if group == "" {
		return library
	}
	voices, ok := library["voices"].([]any)
	if !ok {
		return library
	}
	kept := make([]any, 0, len(voices))
	for _, raw := range voices {
		item, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if official, _ := item["official"].(bool); official {
			kept = append(kept, item)
		}
	}
	filtered := make(map[string]any, len(library))
	maps.Copy(filtered, library)
	filtered["voices"] = kept
	return filtered
}

// effectiveVoiceGroup reports the group whose route the adapter will use: the
// explicitly requested group when the caller may use it, otherwise the
// session/token group. Mirrors resolveVoiceChannel's own precedence.
func effectiveVoiceGroup(c *gin.Context) string {
	group := model.NormalizeVoiceGroup(c.GetString("group"))
	if requested := c.Query("group"); requested != "" && requested != "auto" {
		requested = model.NormalizeVoiceGroup(requested)
		if userCache, err := model.GetUserCache(c.GetInt("id")); err == nil && userCache != nil {
			if voiceGroupAllowed(c.GetInt("id"), userCache.Group, requested) {
				return requested
			}
		}
	}
	return group
}

func CloneUserVoice(c *gin.Context) {
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	contentType := c.GetHeader("Content-Type")
	if !strings.HasPrefix(contentType, "multipart/form-data") {
		common.ApiErrorMsg(c, "请先选择要上传的录音文件")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxVoiceUploadBytes)
	body, err := io.ReadAll(c.Request.Body)
	if err != nil {
		common.ApiErrorMsg(c, "录音读取失败，请确认文件小于 20 MB 再重新上传")
		return
	}
	if len(body) == 0 {
		common.ApiErrorMsg(c, "录音文件是空的，请重新选择一段录音")
		return
	}

	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, "/v1/voices/clone", body, contentType)
	if err != nil {
		common.ApiErrorMsg(c, "克隆提交没成功，请换一段录音再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}

	var voice upstreamVoice
	if err := common.Unmarshal(payload, &voice); err != nil || (voice.Id == "" && voice.VoiceId == "") {
		common.ApiErrorMsg(c, "克隆提交后返回异常，请过几分钟到音色列表查看状态")
		return
	}
	voiceId := voice.Id
	if voiceId == "" {
		voiceId = voice.VoiceId
	}
	record := &model.UserVoice{
		UserId:      c.GetInt("id"),
		VoiceId:     voiceId,
		VoiceName:   voice.VoiceName,
		LanguageTag: voice.LanguageTag,
		Gender:      voice.Gender,
		Status:      voice.Status,
		Visibility:  model.NormalizeNewVoiceVisibility(c.Query("visibility")),
		Engine:      model.VoiceEngineStandard,
	}
	if err := model.CreateUserVoice(record); err != nil {
		// The clone itself succeeded upstream; the record only carries
		// ownership, so surface a message instead of failing the clone.
		common.SysError("failed to record cloned voice: " + err.Error())
	}
	common.ApiSuccess(c, voice)
}

func DeleteUserVoice(c *gin.Context) {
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
	if record, err := model.GetUserVoiceByVoiceId(voiceId); err == nil && record != nil && record.Engine == model.VoiceEngineOfficial {
		deleteOfficialUserVoice(c, channel, record)
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodDelete, "/v1/voices/"+url.PathEscape(voiceId), nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "删除没成功，请刷新页面后再试")
		return
	}
	if status == http.StatusNotFound || voiceGoneUpstream(payload) {
		// The adapter never had (or already dropped) this voice, so the site's
		// own record is all that is left — typically a clone submission the
		// adapter accepted but never turned into a usable voice. Dropping the
		// record is the deletion the user asked for; reporting upstream's 404
		// instead leaves a row the studio cannot clear.
		if err := model.DeleteUserVoiceRecord(voiceId); err != nil {
			common.SysError("failed to delete voice record: " + err.Error())
			common.ApiErrorMsg(c, "这条音色记录没删掉，请刷新页面后再试")
			return
		}
		common.ApiSuccess(c, nil)
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}
	if err := model.DeleteUserVoiceRecord(voiceId); err != nil {
		common.SysError("failed to delete voice record: " + err.Error())
	}
	common.ApiSuccess(c, nil)
}

// UpdateUserVoiceVisibility toggles a cloned voice between public (everyone on
// the site may use it) and private (only the owner may see and synthesize).
// Metadata only, so it never talks to the adapter.
func UpdateUserVoiceVisibility(c *gin.Context) {
	voiceId := strings.TrimSpace(c.Param("id"))
	if voiceId == "" {
		common.ApiErrorMsg(c, "没有找到要操作的音色，请刷新页面后再试")
		return
	}
	if err := authorizeOwnedVoice(c, voiceId); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	var body struct {
		Visibility string `json:"visibility"`
		Consent    bool   `json:"consent"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "请求信息不完整，请刷新页面后重试")
		return
	}
	visibility := model.NormalizeVoiceVisibility(body.Visibility)
	if visibility == model.VoiceVisibilityPublic && !body.Consent {
		record, err := model.GetUserVoiceByVoiceId(voiceId)
		if err != nil {
			common.ApiErrorMsg(c, "音色记录读不出来，请刷新页面再试")
			return
		}
		if record != nil && record.Engine == model.VoiceEngineOfficial {
			common.ApiErrorMsg(c, officialCloneConsentMessage)
			return
		}
	}
	if err := model.UpdateUserVoiceVisibility(voiceId, visibility); err != nil {
		common.ApiErrorMsg(c, "可见性没保存成功，请重试")
		return
	}
	common.ApiSuccess(c, gin.H{"visibility": visibility})
}

func RetryUserVoice(c *gin.Context) {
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
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, "/v1/voices/"+url.PathEscape(voiceId)+"/retry", nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "重试没成功，请稍后再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}
	common.ApiSuccess(c, nil)
}

func authorizeOwnedVoice(c *gin.Context, voiceId string) error {
	isAdmin := c.GetInt("role") >= common.RoleAdminUser
	record, err := model.GetUserVoiceByVoiceId(voiceId)
	if err != nil {
		return errors.New("音色记录读不出来，请刷新页面再试")
	}
	if record == nil {
		// Voices cloned before ownership tracking (or from the upstream
		// console) have no owner; only admins may remove them.
		if isAdmin {
			return nil
		}
		return errors.New("这个音色不是你创建的，不能修改")
	}
	if record.UserId != c.GetInt("id") && !isAdmin {
		return errors.New("这个音色不是你创建的，不能修改")
	}
	return nil
}
