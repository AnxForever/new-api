package controller

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
)

// pronunciationRule mirrors the speech adapter's rule shape. Alias rules
// replace a word with what should be read in its place; phoneme rules hand the
// account IPA so it pronounces the word exactly as written, which plain text
// replacement cannot express.
type pronunciationRule struct {
	StringToReplace string `json:"string_to_replace"`
	Type            string `json:"type"`
	Alias           string `json:"alias,omitempty"`
	Phoneme         string `json:"phoneme,omitempty"`
	Alphabet        string `json:"alphabet,omitempty"`
	CaseSensitive   *bool  `json:"case_sensitive,omitempty"`
	WordBoundaries  *bool  `json:"word_boundaries,omitempty"`
}

func normalizePronunciationDictName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", errors.New("请先给发音词典起个名字")
	}
	if utf8.RuneCountInString(name) > model.PronunciationDictNameRunes {
		return "", fmt.Errorf("名字最多 %d 个字，请改短一点", model.PronunciationDictNameRunes)
	}
	return name, nil
}

func normalizePronunciationRules(raw json.RawMessage) ([]pronunciationRule, error) {
	if len(raw) == 0 {
		return nil, errors.New("发音词典至少要有 1 条规则，比如把 GPT 念成「G P T」")
	}
	var rules []pronunciationRule
	if err := common.Unmarshal(raw, &rules); err != nil {
		return nil, errors.New("发音规则的格式不对，请刷新页面后再试")
	}
	if len(rules) == 0 || len(rules) > model.PronunciationDictMaxRules {
		return nil, model.ErrPronunciationDictBadRules
	}
	cleaned := make([]pronunciationRule, 0, len(rules))
	for _, rule := range rules {
		word := strings.TrimSpace(rule.StringToReplace)
		if word == "" || utf8.RuneCountInString(word) > 64 {
			return nil, errors.New("每条规则都要填「原文」，最长 64 个字符")
		}
		kind := strings.ToLower(strings.TrimSpace(rule.Type))
		if kind == "" {
			kind = "alias"
		}
		item := pronunciationRule{
			StringToReplace: word,
			Type:            kind,
			CaseSensitive:   rule.CaseSensitive,
			WordBoundaries:  rule.WordBoundaries,
		}
		switch kind {
		case "alias":
			alias := strings.TrimSpace(rule.Alias)
			if alias == "" || utf8.RuneCountInString(alias) > 200 {
				return nil, fmt.Errorf("「%s」要填替换后的读法，最长 200 个字符", word)
			}
			item.Alias = alias
		case "phoneme":
			phoneme := strings.TrimSpace(rule.Phoneme)
			alphabet := strings.ToLower(strings.TrimSpace(rule.Alphabet))
			if alphabet == "" {
				alphabet = "ipa"
			}
			if phoneme == "" || utf8.RuneCountInString(phoneme) > 200 {
				return nil, fmt.Errorf("「%s」要填音标，最长 200 个字符", word)
			}
			if alphabet != "ipa" {
				return nil, errors.New("音标目前只支持 ipa")
			}
			item.Phoneme = phoneme
			item.Alphabet = alphabet
		default:
			return nil, errors.New("规则类型只有替换读法（alias）和音标（phoneme）两种")
		}
		cleaned = append(cleaned, item)
	}
	return cleaned, nil
}

func pronunciationDictView(record *model.UserPronunciationDict) gin.H {
	rules := json.RawMessage(record.Rules)
	if len(rules) == 0 {
		rules = json.RawMessage("[]")
	}
	return gin.H{
		"id":         record.Id,
		"dict_id":    record.DictId,
		"name":       record.Name,
		"rules":      rules,
		"rule_count": record.RuleCount,
		"created_at": record.CreatedAt,
		"updated_at": record.UpdatedAt,
	}
}

// pronunciationAdapterFailure turns an adapter refusal into a sentence a user
// can act on. The adapter already answers in Chinese; anything else falls back
// to a generic retry hint.
func pronunciationAdapterFailure(status int, payload []byte) string {
	message := strings.TrimSpace(upstreamVoiceMessage(status, payload))
	if message == "" {
		return "发音词典操作没成功，请稍后再试"
	}
	return message
}

func callPronunciationAdapter(c *gin.Context, channel *model.Channel, path string, body map[string]any) (int, []byte, error) {
	payload, err := common.Marshal(body)
	if err != nil {
		return 0, nil, err
	}
	return voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost, path, payload, "application/json")
}

func ListPronunciationDictionaries(c *gin.Context) {
	records, err := model.ListUserPronunciationDicts(c.GetInt("id"))
	if err != nil {
		common.ApiErrorMsg(c, "发音词典读不出来，请刷新页面再试")
		return
	}
	items := make([]gin.H, 0, len(records))
	for index := range records {
		items = append(items, pronunciationDictView(&records[index]))
	}
	common.ApiSuccess(c, gin.H{"items": items, "max_rules": model.PronunciationDictMaxRules})
}

func CreatePronunciationDictionary(c *gin.Context) {
	userId := c.GetInt("id")
	var body struct {
		Name  string          `json:"name"`
		Rules json.RawMessage `json:"rules"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "发音词典的内容没读出来，请刷新页面后再试")
		return
	}
	name, err := normalizePronunciationDictName(body.Name)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	rules, err := normalizePronunciationRules(body.Rules)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	count, err := model.CountUserPronunciationDicts(userId)
	if err != nil {
		common.ApiErrorMsg(c, "发音词典读不出来，请刷新页面再试")
		return
	}
	if count >= model.PronunciationDictMaxPerUser {
		common.ApiErrorMsg(c, model.ErrPronunciationDictTooMany.Error())
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	dictId := common.GetUUID()
	status, response, err := callPronunciationAdapter(c, channel, "/v1/official-dictionaries", map[string]any{
		"dictionary_id": dictId,
		"name":          name,
		"rules":         rules,
	})
	if err != nil {
		common.ApiErrorMsg(c, "发音词典没保存成功，请稍后再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, pronunciationAdapterFailure(status, response))
		return
	}
	rulesJSON, err := common.Marshal(rules)
	if err != nil {
		common.ApiErrorMsg(c, "发音词典没保存成功，请稍后再试")
		return
	}
	record := &model.UserPronunciationDict{
		UserId:    userId,
		DictId:    dictId,
		Name:      name,
		Rules:     string(rulesJSON),
		RuleCount: len(rules),
	}
	if err := model.CreateUserPronunciationDict(record); err != nil {
		// Undo the upstream copy so a retry does not leave an orphan behind.
		_, _, _ = voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost,
			"/v1/official-dictionaries/"+url.PathEscape(dictId)+"/archive", nil, "")
		common.SysError("failed to record pronunciation dictionary: " + err.Error())
		common.ApiErrorMsg(c, "发音词典没保存下来，请刷新页面后再试")
		return
	}
	common.ApiSuccess(c, pronunciationDictView(record))
}

func UpdatePronunciationDictionary(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiErrorMsg(c, model.ErrPronunciationDictNotFound.Error())
		return
	}
	record, err := model.GetUserPronunciationDict(c.GetInt("id"), id)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	var body struct {
		Name  string          `json:"name"`
		Rules json.RawMessage `json:"rules"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		common.ApiErrorMsg(c, "发音词典的内容没读出来，请刷新页面后再试")
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = record.Name
	}
	name, err = normalizePronunciationDictName(name)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	rules, err := normalizePronunciationRules(body.Rules)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	channel, err := resolveVoiceChannel(c, c.Query("model"))
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	status, response, err := callPronunciationAdapter(c, channel,
		"/v1/official-dictionaries/"+url.PathEscape(record.DictId)+"/rules",
		map[string]any{"name": name, "rules": rules})
	if err != nil {
		common.ApiErrorMsg(c, "发音词典没保存成功，请稍后再试")
		return
	}
	if status < 200 || status >= 300 {
		common.ApiErrorMsg(c, pronunciationAdapterFailure(status, response))
		return
	}
	rulesJSON, err := common.Marshal(rules)
	if err != nil {
		common.ApiErrorMsg(c, "发音词典没保存成功，请稍后再试")
		return
	}
	if err := model.UpdateUserPronunciationDict(record.Id, name, string(rulesJSON), len(rules)); err != nil {
		common.SysError("failed to update pronunciation dictionary: " + err.Error())
		common.ApiErrorMsg(c, "发音词典改好了，但记录没存下来，请刷新页面看看")
		return
	}
	record.Name = name
	record.Rules = string(rulesJSON)
	record.RuleCount = len(rules)
	common.ApiSuccess(c, pronunciationDictView(record))
}

func DeletePronunciationDictionary(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiErrorMsg(c, model.ErrPronunciationDictNotFound.Error())
		return
	}
	record, err := model.GetUserPronunciationDict(c.GetInt("id"), id)
	if err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	// The upstream copy is shared by the whole site, so removing the row while
	// it still exists would quietly burn account space. Archive first; a
	// missing upstream copy (404) is the state we want anyway.
	if channel, channelErr := resolveVoiceChannel(c, c.Query("model")); channelErr != nil {
		common.SysError("cannot reach the voice channel to archive a dictionary: " + channelErr.Error())
	} else {
		status, response, callErr := voiceAdapterRequest(c.Request.Context(), channel, http.MethodPost,
			"/v1/official-dictionaries/"+url.PathEscape(record.DictId)+"/archive", nil, "")
		if callErr != nil {
			common.ApiErrorMsg(c, "删除没成功，请稍后再试")
			return
		}
		if status != http.StatusNotFound && (status < 200 || status >= 300) {
			common.ApiErrorMsg(c, pronunciationAdapterFailure(status, response))
			return
		}
	}
	if err := model.DeleteUserPronunciationDict(record.UserId, record.Id); err != nil {
		common.ApiErrorMsg(c, err.Error())
		return
	}
	common.ApiSuccess(c, gin.H{"id": record.Id, "dict_id": record.DictId})
}
