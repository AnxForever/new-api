package controller

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNormalizePronunciationRules(t *testing.T) {
	rules, err := normalizePronunciationRules([]byte(
		`[{"string_to_replace":"GPT","type":"alias","alias":"G P T"},` +
			`{"string_to_replace":"tomato","type":"phoneme","phoneme":"təˈmɑːtoʊ"}]`,
	))
	require.NoError(t, err)
	require.Len(t, rules, 2)
	assert.Equal(t, "GPT", rules[0].StringToReplace)
	assert.Equal(t, "G P T", rules[0].Alias)
	assert.Equal(t, "phoneme", rules[1].Type)
	assert.Equal(t, "ipa", rules[1].Alphabet, "the alphabet defaults to ipa")

	for name, raw := range map[string]string{
		"empty list":       `[]`,
		"missing body":     ``,
		"blank word":       `[{"string_to_replace":" ","type":"alias","alias":"x"}]`,
		"alias missing":    `[{"string_to_replace":"a","type":"alias"}]`,
		"phoneme missing":  `[{"string_to_replace":"a","type":"phoneme"}]`,
		"unknown alphabet": `[{"string_to_replace":"a","type":"phoneme","phoneme":"x","alphabet":"arpabet"}]`,
		"unknown type":     `[{"string_to_replace":"a","type":"regex"}]`,
		"not json":         `nope`,
	} {
		t.Run(name, func(t *testing.T) {
			_, err := normalizePronunciationRules([]byte(raw))
			require.Error(t, err)
		})
	}

	tooMany := make([]string, 0, model.PronunciationDictMaxRules+1)
	for i := 0; i <= model.PronunciationDictMaxRules; i++ {
		tooMany = append(tooMany, `{"string_to_replace":"w`+string(rune('a'+i%26))+`","type":"alias","alias":"x"}`)
	}
	_, err = normalizePronunciationRules([]byte("[" + strings.Join(tooMany, ",") + "]"))
	require.Error(t, err)
}

func TestNormalizePronunciationDictName(t *testing.T) {
	name, err := normalizePronunciationDictName("  我的读音  ")
	require.NoError(t, err)
	assert.Equal(t, "我的读音", name)

	_, err = normalizePronunciationDictName("   ")
	require.Error(t, err)

	_, err = normalizePronunciationDictName(strings.Repeat("名", model.PronunciationDictNameRunes+1))
	require.Error(t, err)
}

func callListDictionaries(t *testing.T, userId int) map[string]any {
	t.Helper()
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/pronunciation-dictionaries", nil)
	c.Set("id", userId)
	ListPronunciationDictionaries(c)
	var response map[string]any
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	return response
}

func TestListPronunciationDictionariesOnlyReturnsTheCallersOwn(t *testing.T) {
	db := setupVoiceCatalogDB(t)
	require.NoError(t, db.AutoMigrate(&model.UserPronunciationDict{}))
	require.NoError(t, model.CreateUserPronunciationDict(&model.UserPronunciationDict{UserId: 7, DictId: "mine-1", Name: "我的", Rules: `[{"string_to_replace":"GPT","type":"alias","alias":"G P T"}]`, RuleCount: 1}))
	require.NoError(t, model.CreateUserPronunciationDict(&model.UserPronunciationDict{UserId: 8, DictId: "theirs", Name: "别人的", Rules: `[]`, RuleCount: 0}))

	response := callListDictionaries(t, 7)
	assert.Equal(t, true, response["success"])
	data, _ := response["data"].(map[string]any)
	require.NotNil(t, data)
	items, _ := data["items"].([]any)
	require.Len(t, items, 1, "another user's dictionary must never be listed")
	item, _ := items[0].(map[string]any)
	assert.Equal(t, "mine-1", item["dict_id"])
	assert.Equal(t, "我的", item["name"])
	assert.EqualValues(t, model.PronunciationDictMaxRules, data["max_rules"], "the studio needs the rule cap")

	empty := callListDictionaries(t, 9)
	emptyData, _ := empty["data"].(map[string]any)
	emptyItems, _ := emptyData["items"].([]any)
	assert.Empty(t, emptyItems)
}
