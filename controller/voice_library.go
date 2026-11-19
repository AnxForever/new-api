package controller

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
)

// The curated community-voice pool. Adding a shared voice turns it into an
// ordinary account voice, so the catalogue and every picker already know it;
// what the site owns is the decision of which voices spend the account's voice
// slots and when an idle one gives its slot back.

type voiceLibraryAddRequest struct {
	SharedVoiceId string `json:"shared_voice_id"`
	PublicOwnerId string `json:"public_owner_id"`
	Name          string `json:"name"`
	Language      string `json:"language"`
	Gender        string `json:"gender"`
	Accent        string `json:"accent"`
	UseCase       string `json:"use_case"`
	Description   string `json:"description"`
	PreviewUrl    string `json:"preview_url"`
	ImageUrl      string `json:"image_url"`
}

// SearchVoiceLibrary browses the community catalogue on the official account.
func SearchVoiceLibrary(c *gin.Context) {
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	query := url.Values{}
	query.Set("query", strings.TrimSpace(c.Query("query")))
	query.Set("page", c.DefaultQuery("page", "0"))
	query.Set("language", strings.TrimSpace(c.Query("language")))
	query.Set("gender", strings.TrimSpace(c.Query("gender")))
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet,
		"/v1/official-library/search?"+query.Encode(), nil, "")
	if err != nil {
		common.ApiErrorMsg(c, "搜索共享音色失败，请稍后再试")
		return
	}
	writeVoiceToolJSON(c, status, payload)
}

// GetVoiceLibraryPool lists the curated voices and the account's free slots.
func GetVoiceLibraryPool(c *gin.Context) {
	items, err := model.ListVoiceLibraryItems()
	if err != nil {
		common.ApiErrorMsg(c, "共享音色池读不出来，请刷新页面再试")
		return
	}
	var quota any
	if channel, channelErr := voiceToolChannel(c); channelErr == nil {
		status, payload, callErr := voiceAdapterRequest(c.Request.Context(), channel, http.MethodGet,
			"/v1/official-library/quota", nil, "")
		if callErr == nil && status >= 200 && status < 300 {
			_ = common.Unmarshal(payload, &quota)
		}
	}
	common.ApiSuccess(c, gin.H{
		"items":     items,
		"quota":     quota,
		"max_items": model.VoiceLibraryMaxItems,
	})
}

func normalizeVoiceLibraryName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" || len([]rune(name)) > 100 {
		return "", errors.New("请先给这个音色起个名字（最多 100 个字）")
	}
	return name, nil
}

// AddVoiceLibraryItem curates one community voice into the pool.
func AddVoiceLibraryItem(c *gin.Context) {
	var body voiceLibraryAddRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "音色的信息没读出来，请刷新页面后再试")
		return
	}
	sharedVoiceId := strings.TrimSpace(body.SharedVoiceId)
	ownerId := strings.TrimSpace(body.PublicOwnerId)
	if sharedVoiceId == "" || ownerId == "" {
		common.ApiErrorMsg(c, "缺少音色信息，请重新搜索后再添加")
		return
	}
	name, err := normalizeVoiceLibraryName(body.Name)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	if existing, err := model.GetActiveVoiceLibraryItem(sharedVoiceId); err == nil && existing != nil {
		common.ApiErrorMsg(c, model.ErrVoiceLibraryExists.Error())
		return
	}
	count, err := model.CountActiveVoiceLibraryItems()
	if err != nil {
		common.ApiErrorMsg(c, "共享音色池读不出来，请刷新页面再试")
		return
	}
	if count >= model.VoiceLibraryMaxItems {
		common.ApiErrorMsg(c, model.ErrVoiceLibraryFull.Error())
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	voiceId, err := addVoiceToLibrary(c, channel, ownerId, sharedVoiceId, name)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	item := &model.VoiceLibraryItem{
		SharedVoiceId: sharedVoiceId,
		VoiceId:       voiceId,
		PublicOwnerId: ownerId,
		Name:          name,
		Language:      strings.TrimSpace(body.Language),
		Gender:        strings.TrimSpace(body.Gender),
		Accent:        strings.TrimSpace(body.Accent),
		UseCase:       strings.TrimSpace(body.UseCase),
		Description:   strings.TrimSpace(body.Description),
		PreviewUrl:    strings.TrimSpace(body.PreviewUrl),
		ImageUrl:      strings.TrimSpace(body.ImageUrl),
		Status:        model.VoiceLibraryActive,
		AddedBy:       c.GetInt("id"),
	}
	if err := model.SaveVoiceLibraryItem(item); err != nil {
		// The account already has it; drop it again so a retry starts clean.
		_, _, _ = voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost,
			"/v1/official-library/remove",
			mustMarshalJSON(map[string]string{"voice_id": voiceId}), "application/json")
		common.SysError("failed to record shared voice: " + err.Error())
		common.ApiErrorMsg(c, "音色加进去了，但记录没保存，请刷新页面后再试")
		return
	}
	model.InvalidateVoiceLibraryCache()
	common.ApiSuccess(c, item)
}

// addVoiceToLibrary asks the adapter to add the voice; when every account has
// only the clone reserve left, one idle pool voice gives its slot back first.
func addVoiceToLibrary(c *gin.Context, channel *model.Channel, ownerId, sharedVoiceId, name string) (string, error) {
	payload := map[string]string{
		"public_owner_id": ownerId,
		"shared_voice_id": sharedVoiceId,
		"name":            name,
	}
	status, response, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost,
		"/v1/official-library/add", mustMarshalJSON(payload), "application/json")
	if err != nil {
		return "", errors.New("添加共享音色失败，请稍后再试")
	}
	if status >= 200 && status < 300 {
		return voiceIdFromAdapter(response)
	}
	if status != http.StatusConflict {
		return "", errors.New(voiceLibraryAdapterMessage(status, response))
	}
	if !evictIdleLibraryVoice(c, channel) {
		return "", model.ErrVoiceLibraryNoEvict
	}
	status, response, err = voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost,
		"/v1/official-library/add", mustMarshalJSON(payload), "application/json")
	if err != nil {
		return "", errors.New("添加共享音色失败，请稍后再试")
	}
	if status < 200 || status >= 300 {
		return "", errors.New(voiceLibraryAdapterMessage(status, response))
	}
	return voiceIdFromAdapter(response)
}

func evictIdleLibraryVoice(c *gin.Context, channel *model.Channel) bool {
	candidate, err := model.EvictableVoiceLibraryItem(common.GetTimestamp())
	if err != nil || candidate == nil {
		return false
	}
	voiceId := candidate.VoiceId
	if voiceId == "" {
		voiceId = candidate.SharedVoiceId
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost,
		"/v1/official-library/remove",
		mustMarshalJSON(map[string]string{"voice_id": voiceId}), "application/json")
	if err != nil {
		return false
	}
	if status != http.StatusNotFound && (status < 200 || status >= 300) {
		common.SysError(fmt.Sprintf("failed to evict idle shared voice %s: %s", candidate.Name, voiceLibraryAdapterMessage(status, payload)))
		return false
	}
	if err := model.MarkVoiceLibraryItemRemoved(candidate.Id, common.GetTimestamp()); err != nil {
		common.SysError("failed to mark evicted shared voice: " + err.Error())
		return false
	}
	model.InvalidateVoiceLibraryCache()
	return true
}

func RemoveVoiceLibraryItem(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiErrorMsg(c, model.ErrVoiceLibraryNotFound.Error())
		return
	}
	var item model.VoiceLibraryItem
	if err := model.DB.First(&item, id).Error; err != nil {
		common.ApiErrorMsg(c, model.ErrVoiceLibraryNotFound.Error())
		return
	}
	if item.Status == model.VoiceLibraryRemoved {
		common.ApiSuccess(c, item)
		return
	}
	channel, err := voiceToolChannel(c)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	voiceId := item.VoiceId
	if voiceId == "" {
		voiceId = item.SharedVoiceId
	}
	status, payload, err := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost,
		"/v1/official-library/remove",
		mustMarshalJSON(map[string]string{"voice_id": voiceId}), "application/json")
	if err != nil {
		common.ApiErrorMsg(c, "移出共享音色失败，请稍后再试")
		return
	}
	// A voice the account no longer has is exactly the state we want.
	if status != http.StatusNotFound && (status < 200 || status >= 300) {
		common.ApiErrorMsg(c, voiceLibraryAdapterMessage(status, payload))
		return
	}
	if err := model.MarkVoiceLibraryItemRemoved(item.Id, common.GetTimestamp()); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	model.InvalidateVoiceLibraryCache()
	item.Status = model.VoiceLibraryRemoved
	common.ApiSuccess(c, item)
}

func voiceIdFromAdapter(payload []byte) (string, error) {
	var parsed struct {
		VoiceId string `json:"voice_id"`
	}
	if err := common.Unmarshal(payload, &parsed); err != nil || strings.TrimSpace(parsed.VoiceId) == "" {
		return "", errors.New("上游没有返回音色 id，请稍后重试")
	}
	return strings.TrimSpace(parsed.VoiceId), nil
}

func voiceLibraryAdapterMessage(status int, payload []byte) string {
	message := strings.TrimSpace(upstreamVoiceMessage(status, payload))
	if message == "" {
		return "共享音色池暂时不可用，请稍后重试"
	}
	return message
}

func mustMarshalJSON(value any) []byte {
	payload, err := common.Marshal(value)
	if err != nil {
		return nil
	}
	return payload
}
