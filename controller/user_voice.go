package controller

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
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
	VoiceId    string            `json:"voice_id"`
	Name       string            `json:"name"`
	Labels     map[string]string `json:"labels"`
	Aliases    []string          `json:"aliases"`
	Source     string            `json:"source"`
	Status     string            `json:"status"`
	Visibility string            `json:"visibility,omitempty"`
	OwnedByMe  bool              `json:"owned_by_me"`
	CanDelete  bool              `json:"can_delete"`
}

type voiceCatalogPayload struct {
	Voices         []voiceCatalogItem `json:"voices"`
	DefaultVoiceId string             `json:"default_voice_id"`
	ClonedError    string             `json:"cloned_error,omitempty"`
}

type upstreamVoice struct {
	Id          string `json:"id"`
	VoiceId     string `json:"voice_id"`
	VoiceName   string `json:"voice_name"`
	LanguageTag string `json:"language_tag"`
	Gender      string `json:"gender"`
	Status      string `json:"status"`
}

// resolveVoiceChannel finds the channel that serves the requested speech model
// so voice management talks to the same adapter that synthesizes the audio.
func resolveVoiceChannel(c *gin.Context, modelName string) (*model.Channel, error) {
	if strings.TrimSpace(modelName) == "" {
		return nil, errors.New("model is required")
	}
	group := c.GetString("group")
	if requested := c.Query("group"); requested != "" && requested != "auto" {
		userCache, err := model.GetUserCache(c.GetInt("id"))
		if err == nil {
			if _, ok := service.GetUserUsableGroups(userCache.Group)[requested]; ok {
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
		return nil, errors.New("当前模型没有可用的语音渠道")
	}
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	parsed, err := url.Parse(baseURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, errors.New("语音渠道地址无效")
	}
	keys := channel.GetKeys()
	if len(keys) == 0 {
		return nil, errors.New("语音渠道缺少密钥")
	}
	return channel, nil
}

func voiceAdapterRequest(ctx context.Context, channel *model.Channel, method string, path string, body []byte, contentType string) (int, []byte, error) {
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
	payload, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	return resp.StatusCode, payload, nil
}

func upstreamVoiceMessage(status int, payload []byte) string {
	var wrapped struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
		Detail  string `json:"detail"`
	}
	if err := common.Unmarshal(payload, &wrapped); err == nil {
		for _, message := range []string{wrapped.Error.Message, wrapped.Message, wrapped.Detail} {
			if strings.TrimSpace(message) != "" {
				return message
			}
		}
	}
	text := strings.TrimSpace(string(payload))
	if len(text) > 300 {
		text = text[:300] + "…"
	}
	if text == "" {
		text = fmt.Sprintf("上游返回 HTTP %d", status)
	}
	return text
}

// GetUserVoiceLibrary proxies the upstream voice libraries (ElevenLabs
// premade/shared and the MiniMax system voices) so the studio can offer voices
// beyond the curated presets. It talks to the same adapter as the catalog, so
// no provider key is exposed to the browser.
func GetUserVoiceLibrary(c *gin.Context) {
	source := strings.TrimSpace(c.Query("source"))
	if source != "default" && source != "shared" && source != "minimax" && source != "capcut" {
		common.ApiErrorMsg(c, "不支持的音色库")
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
	status, payload, err := voiceAdapterRequest(
		c.Request.Context(),
		channel,
		http.MethodGet,
		"/v1/voices/library?"+query.Encode(),
		nil,
		"",
	)
	if err != nil {
		common.ApiErrorMsg(c, "读取音色库失败: "+err.Error())
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}
	var library map[string]any
	if err := common.Unmarshal(payload, &library); err != nil {
		common.ApiErrorMsg(c, "音色库返回了无法识别的数据")
		return
	}
	common.ApiSuccess(c, library)
}

// GetUserVoicePreview streams a protected library preview (CapCut serves its
// samples with the account key, so the browser cannot load them directly).
func GetUserVoicePreview(c *gin.Context) {
	if strings.TrimSpace(c.Query("source")) != "capcut" {
		common.ApiErrorMsg(c, "不支持的试听来源")
		return
	}
	voiceID := strings.TrimSpace(c.Query("voice_id"))
	if voiceID == "" || len(voiceID) > 64 || strings.ContainsAny(voiceID, "/?#") {
		common.ApiErrorMsg(c, "无效的音色")
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	path := "/v1/voices/preview?source=capcut&voice_id=" + url.QueryEscape(voiceID)
	streamVoiceAdapterFile(c, channel, path)
}

// streamVoiceAdapterFile relays a binary adapter response without buffering it
// in memory.
func streamVoiceAdapterFile(c *gin.Context, channel *model.Channel, path string) {
	baseURL := strings.TrimRight(channel.GetBaseURL(), "/")
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodGet, baseURL+path, nil)
	if err != nil {
		common.ApiErrorMsg(c, "请求上游失败")
		return
	}
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	resp, err := voiceProxyClient.Do(req)
	if err != nil {
		common.ApiErrorMsg(c, "读取上游音频失败: "+err.Error())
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
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, "/v1/voices", nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "读取音色列表失败: "+err.Error())
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}
	var catalog voiceCatalogPayload
	if err := common.Unmarshal(payload, &catalog); err != nil {
		common.ApiErrorMsg(c, "当前语音渠道不支持音色管理")
		return
	}
	if catalog.Voices == nil {
		catalog.Voices = []voiceCatalogItem{}
	}

	catalog = filterVisibleVoices(catalog, c.GetInt("id"), c.GetInt("role") >= common.RoleAdminUser)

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
			owned, err := model.GetUserVoiceByVoiceId(item.VoiceId)
			if err != nil {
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
				// 站点外克隆、或早于归属记录的音色：沿用全站共享的旧行为。
				item.Visibility = model.VoiceVisibilityPublic
			}
			item.CanDelete = isAdmin || item.OwnedByMe
		}
		visible = append(visible, item)
	}
	catalog.Voices = visible
	return catalog
}

// GetAPIVoiceCatalog lists the voices an API-key client may synthesize with.
// The speech error text tells clients to fetch GET /v1/voices; before this
// route existed that advice named an endpoint only the adapter served, so a
// client stuck on a bad voice id had no way to discover a working one.
func GetAPIVoiceCatalog(c *gin.Context) {
	modelName := strings.TrimSpace(c.Query("model"))
	if modelName == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": gin.H{
			"message": "请通过 ?model= 指定语音模型，例如 ?model=eleven-v4",
			"type":    "invalid_request_error",
		}})
		return
	}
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
	channel, err := resolveVoiceChannel(c, modelName)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": gin.H{"message": err.Error(), "type": "invalid_request_error"}})
		return
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet, "/v1/voices", nil, "")
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": gin.H{"message": "读取音色列表失败", "type": "api_error"}})
		return
	}
	if status < 200 || status >= 300 {
		c.JSON(http.StatusBadGateway, gin.H{"error": gin.H{"message": upstreamVoiceMessage(status, payload), "type": "api_error"}})
		return
	}
	var catalog voiceCatalogPayload
	if err := common.Unmarshal(payload, &catalog); err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": gin.H{"message": "当前语音渠道不支持音色列表", "type": "api_error"}})
		return
	}
	if catalog.Voices == nil {
		catalog.Voices = []voiceCatalogItem{}
	}
	c.JSON(http.StatusOK, filterVisibleVoices(catalog, c.GetInt("id"), user.Role >= common.RoleAdminUser))
}

func CloneUserVoice(c *gin.Context) {
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	contentType := c.GetHeader("Content-Type")
	if !strings.HasPrefix(contentType, "multipart/form-data") {
		common.ApiErrorMsg(c, "请上传音频文件")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxVoiceUploadBytes)
	body, err := io.ReadAll(c.Request.Body)
	if err != nil {
		common.ApiErrorMsg(c, "音频文件过大或读取失败")
		return
	}
	if len(body) == 0 {
		common.ApiErrorMsg(c, "音频文件为空")
		return
	}

	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, "/v1/voices/clone", body, contentType)
	if err != nil {
		common.ApiErrorMsg(c, "提交克隆任务失败: "+err.Error())
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, upstreamVoiceMessage(status, payload))
		return
	}

	var voice upstreamVoice
	if err := common.Unmarshal(payload, &voice); err != nil || (voice.Id == "" && voice.VoiceId == "") {
		common.ApiErrorMsg(c, "上游返回了无法识别的克隆结果")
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
		common.ApiErrorMsg(c, "缺少音色 ID")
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
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodDelete, "/v1/voices/"+url.PathEscape(voiceId), nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "删除音色失败: "+err.Error())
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
		common.ApiErrorMsg(c, "缺少音色 ID")
		return
	}
	if err := authorizeOwnedVoice(c, voiceId); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	var body struct {
		Visibility string `json:"visibility"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "无效的请求参数")
		return
	}
	visibility := model.NormalizeVoiceVisibility(body.Visibility)
	if err := model.UpdateUserVoiceVisibility(voiceId, visibility); err != nil {
		common.ApiErrorMsg(c, "保存音色可见性失败")
		return
	}
	common.ApiSuccess(c, gin.H{"visibility": visibility})
}

func RetryUserVoice(c *gin.Context) {
	voiceId := strings.TrimSpace(c.Param("id"))
	if voiceId == "" {
		common.ApiErrorMsg(c, "缺少音色 ID")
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
		common.ApiErrorMsg(c, "重试克隆失败: "+err.Error())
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
		return errors.New("读取音色记录失败")
	}
	if record == nil {
		// Voices cloned before ownership tracking (or from the upstream
		// console) have no owner; only admins may remove them.
		if isAdmin {
			return nil
		}
		return errors.New("没有权限操作该音色")
	}
	if record.UserId != c.GetInt("id") && !isAdmin {
		return errors.New("没有权限操作该音色")
	}
	return nil
}
