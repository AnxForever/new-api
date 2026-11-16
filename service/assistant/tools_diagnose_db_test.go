package assistant

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupDiagnoseDB(t *testing.T) *gorm.DB {
	t.Helper()
	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousMainType, previousLogType := common.MainDatabaseType(), common.LogDatabaseType()
	previousRedis, previousMemory := common.RedisEnabled, common.MemoryCacheEnabled
	t.Cleanup(func() {
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousMainType, previousLogType)
		common.RedisEnabled, common.MemoryCacheEnabled = previousRedis, previousMemory
	})
	common.RedisEnabled, common.MemoryCacheEnabled = false, false
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("sqlite handle: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	model.DB, model.LOG_DB = db, db
	common.SetDatabaseTypes(common.DatabaseTypeSQLite, common.DatabaseTypeSQLite)
	if err := db.AutoMigrate(&model.Log{}, &model.TopUp{}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return db
}

func TestDiagnoseAccessListsOwnKeysAndGroupState(t *testing.T) {
	db := setupDiagnoseDB(t)
	if err := db.AutoMigrate(&model.Token{}, &model.Ability{}); err != nil {
		t.Fatalf("migrate token: %v", err)
	}
	mineKey := strings.Repeat("m", 16)
	otherKey := strings.Repeat("o", 16)
	tokens := []model.Token{
		{UserId: 7, Name: "mine", Key: mineKey, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1},
		{UserId: 8, Name: "someone-else", Key: otherKey, Status: common.TokenStatusEnabled, UnlimitedQuota: true, ExpiredTime: -1},
	}
	for index := range tokens {
		if err := db.Create(&tokens[index]).Error; err != nil {
			t.Fatalf("seed token: %v", err)
		}
	}
	model.InvalidatePricingCache()
	t.Cleanup(model.InvalidatePricingCache)

	result, err := executeDiagnoseAccess(context.Background(), toolEnv{UserID: 7}, json.RawMessage(`{"model":"definitely-not-a-model"}`))
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	payload, _ := common.Marshal(result.ModelContent)
	text := string(payload)
	if !strings.Contains(text, "mine") || strings.Contains(text, "someone-else") {
		t.Fatalf("diagnosis must list only the caller's keys: %s", text)
	}
	if !strings.Contains(text, "model_not_offered") {
		t.Fatalf("an unlisted model should be reported as not offered: %s", text)
	}
	if strings.Contains(text, mineKey) {
		t.Fatalf("full key leaked: %s", text)
	}
	if !strings.Contains(text, "mmmm**********mmmm") {
		t.Fatalf("masked key missing: %s", text)
	}
}

func TestRecentRequestErrorsStaysScopedAndRedacted(t *testing.T) {
	db := setupDiagnoseDB(t)
	now := time.Now().Unix()
	rows := []model.Log{
		{UserId: 7, Type: model.LogTypeError, CreatedAt: now, ModelName: "gpt-4o", TokenName: "my-key",
			Content: "upstream https://api.secret-host.example/v1 returned 503 from 10.9.8.7"},
		{UserId: 8, Type: model.LogTypeError, CreatedAt: now, ModelName: "gpt-4o", Content: "other user's failure"},
	}
	for index := range rows {
		if err := db.Create(&rows[index]).Error; err != nil {
			t.Fatalf("seed log: %v", err)
		}
	}

	result, err := executeRecentRequestErrors(context.Background(), toolEnv{UserID: 7}, json.RawMessage(`{"limit":5}`))
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	payload, err := common.Marshal(result.ModelContent)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	text := string(payload)
	if !strings.Contains(text, "gpt-4o") {
		t.Fatalf("own error missing: %s", text)
	}
	if strings.Contains(text, "other user") {
		t.Fatalf("leaked another user's log: %s", text)
	}
	for _, forbidden := range []string{"secret-host.example", "10.9.8.7"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("result still contains %q: %s", forbidden, text)
		}
	}
}

func TestRecentRequestErrorsExplainsVoiceNotFound(t *testing.T) {
	db := setupDiagnoseDB(t)
	now := time.Now().Unix()
	content := "status_code=400, The selected voice was not found. 该音色不在本站账号的可用列表里，请先调用 GET /v1/voices 取一个可用音色 id，不要反复重试同一个 id。"
	if err := db.Create(&model.Log{UserId: 7, Type: model.LogTypeError, CreatedAt: now, ModelName: "eleven-v4", Content: content}).Error; err != nil {
		t.Fatalf("seed log: %v", err)
	}

	result, err := executeRecentRequestErrors(context.Background(), toolEnv{UserID: 7}, json.RawMessage(`{"model":"eleven-v4"}`))
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	payload, err := common.Marshal(result.ModelContent)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	text := string(payload)
	if !strings.Contains(text, "音色工坊") {
		t.Fatalf("a voice-not-found log should carry the site action in plain words: %s", text)
	}
	if !strings.Contains(text, `"hints"`) {
		t.Fatalf("hints field missing: %s", text)
	}
}

func TestLookupPaymentOrderRequiresOwnership(t *testing.T) {
	db := setupDiagnoseDB(t)
	now := time.Now().Unix()
	orders := []model.TopUp{
		{UserId: 7, Amount: 100, Money: 10, TradeNo: "own-order", Status: common.TopUpStatusSuccess, CreateTime: now, CompleteTime: now},
		{UserId: 8, Amount: 100, Money: 10, TradeNo: "other-order", Status: common.TopUpStatusPending, CreateTime: now},
		{UserId: 7, Amount: 100, Money: 10, TradeNo: "old-pending", Status: common.TopUpStatusPending, CreateTime: now - 3600},
	}
	for index := range orders {
		if err := db.Create(&orders[index]).Error; err != nil {
			t.Fatalf("seed topup: %v", err)
		}
	}

	result, err := executeLookupPaymentOrder(context.Background(), toolEnv{UserID: 7}, json.RawMessage(`{"trade_no":"other-order"}`))
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	payload, _ := common.Marshal(result.ModelContent)
	if !strings.Contains(string(payload), "order_not_found") {
		t.Fatalf("another user's order must not resolve: %s", payload)
	}

	result, err = executeLookupPaymentOrder(context.Background(), toolEnv{UserID: 7}, json.RawMessage(`{"limit":5}`))
	if err != nil {
		t.Fatalf("execute list: %v", err)
	}
	payload, _ = common.Marshal(result.ModelContent)
	text := string(payload)
	if !strings.Contains(text, "own-order") || !strings.Contains(text, "old-pending") {
		t.Fatalf("recent orders missing: %s", text)
	}
	if strings.Contains(text, "other-order") {
		t.Fatalf("leaked another user's order: %s", text)
	}
	if !strings.Contains(text, "超过 30 分钟") {
		t.Fatalf("a stale pending order should produce a hint: %s", text)
	}
}

func TestGetModelPriceUsesSelectableGroupsAndUnits(t *testing.T) {
	db := setupDiagnoseDB(t)
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.Channel{}, &model.Ability{}, &model.Model{}, &model.Vendor{}))

	savedGroups := setting.UserUsableGroups2JSONString()
	savedGroupRatios := ratio_setting.GroupRatio2JSONString()
	savedUserRatios := ratio_setting.GroupGroupRatio2JSONString()
	savedPrices := ratio_setting.ModelPrice2JSONString()
	savedRatios := ratio_setting.ModelRatio2JSONString()
	savedCompletions := ratio_setting.CompletionRatio2JSONString()
	aliases := config.GlobalConfig.Get("group_billing_alias").(*ratio_setting.GroupBillingAliasSetting)
	savedAliases := aliases.Aliases.ReadAll()
	billing := config.GlobalConfig.Get("billing_setting").(*billing_setting.BillingSetting)
	savedBilling := *billing
	general := operation_setting.GetGeneralSetting()
	savedDisplay, savedExchange, savedUnit := general.QuotaDisplayType, operation_setting.USDExchangeRate, common.QuotaPerUnit
	t.Cleanup(func() {
		require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(savedGroups))
		require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(savedGroupRatios))
		require.NoError(t, ratio_setting.UpdateGroupGroupRatioByJSONString(savedUserRatios))
		require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(savedPrices))
		require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(savedRatios))
		require.NoError(t, ratio_setting.UpdateCompletionRatioByJSONString(savedCompletions))
		aliases.Aliases.Clear()
		aliases.Aliases.AddAll(savedAliases)
		*billing = savedBilling
		general.QuotaDisplayType, operation_setting.USDExchangeRate, common.QuotaPerUnit = savedDisplay, savedExchange, savedUnit
		model.InvalidatePricingCache()
	})

	// The user's own group remains usable even when it is absent from the
	// site's selectable-group list; the private group must remain invisible.
	require.NoError(t, setting.UpdateUserUsableGroupsByJSONString(`{"生图":"","生图免费":"","语音":"","Gemini按次":"","Gemini按量":""}`))
	require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"对话":1,"生图":1,"生图免费":0,"语音":1,"Gemini按次":1,"Gemini按量":0.16,"内部":1}`))
	require.NoError(t, ratio_setting.UpdateGroupGroupRatioByJSONString(`{"对话":{"生图":0.5,"Gemini按量":0.2}}`))
	require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{"gpt-image-2":0.02,"gpt-image-2.5":0.03,"gpt-image-20":0.2,"gemini-3.8-flash":0.01,"gemini-3.8-flash-high":0.02,"gemini-3.80-flash":0.03,"gemini-38-flash":0.04,"gemini-2.5-flash":0.05,"price-gemini":0.01,"plain-paid":0.04,"private-only-model":9,"price-dynamic":0.5,"price-alias-dynamic":0.01}`))
	require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(`{"price-gemini-token-internal":0.375,"eleven-v4":120.45,"eleven-flash-v2.5":60.225,"tts-1":60.225,"other-tts":2,"gpt-4o-mini-tts":60.225,"metadata-char-tts":2}`))
	require.NoError(t, ratio_setting.UpdateCompletionRatioByJSONString(`{"price-gemini-token-internal":5,"eleven-v4":1,"eleven-flash-v2.5":1,"tts-1":1,"other-tts":3}`))
	aliases.Aliases.Clear()
	aliases.Aliases.Set("Gemini按量", map[string]string{"price-gemini": "price-gemini-token-internal", "gemini-3.8-flash": "price-gemini-token-internal", "price-alias-dynamic": "dynamic-billing-internal"})
	*billing = billing_setting.BillingSetting{
		BillingMode: map[string]string{"price-dynamic": billing_setting.BillingModeTieredExpr, "dynamic-billing-internal": billing_setting.BillingModeTieredExpr},
		BillingExpr: map[string]string{"price-dynamic": "0.5", "dynamic-billing-internal": `tier("base", p * 2 + c * 8)`},
	}
	general.QuotaDisplayType, operation_setting.USDExchangeRate, common.QuotaPerUnit = operation_setting.QuotaDisplayTypeCNY, 1, 500000
	require.NoError(t, db.Create(&model.User{Id: 41, Username: "price-user", Group: "对话", Status: common.UserStatusEnabled}).Error)
	require.NoError(t, db.Create(&model.Channel{Id: 901, Type: constant.ChannelTypeOpenAI, Status: common.ChannelStatusEnabled, Name: "price-test"}).Error)
	for _, meta := range []model.Model{
		{ModelName: "tts-1", Status: 1, NameRule: model.NameRuleExact, Description: "本站兼容语音。按输入字符计费，单价见下方；输出音频不另收费。"},
		{ModelName: "metadata-char-tts", Status: 1, NameRule: model.NameRuleExact, Description: "按输入字符计费。"},
	} {
		require.NoError(t, db.Create(&meta).Error)
	}
	for modelName, groups := range map[string][]string{
		"gpt-image-2":           {"生图", "生图免费"},
		"gpt-image-2.5":         {"生图"},
		"gpt-image-20":          {"生图"},
		"gemini-3.8-flash":      {"对话", "Gemini按次", "Gemini按量"},
		"gemini-3.8-flash-high": {"Gemini按次"},
		"gemini-3.80-flash":     {"Gemini按次"},
		"gemini-38-flash":       {"Gemini按次"},
		"gemini-2.5-flash":      {"Gemini按次"},
		"price-gemini":          {"对话", "Gemini按次", "Gemini按量"},
		"eleven-v4":             {"语音"},
		"eleven-flash-v2.5":     {"语音"},
		"tts-1":                 {"语音"},
		"other-tts":             {"语音"},
		"gpt-4o-mini-tts":       {"语音"},
		"metadata-char-tts":     {"语音"},
		"plain-paid":            {"对话"},
		"price-dynamic":         {"对话"},
		"price-alias-dynamic":   {"对话", "Gemini按量"},
		"private-only-model":    {"内部"},
	} {
		for _, group := range groups {
			require.NoError(t, db.Create(&model.Ability{Group: group, Model: modelName, ChannelId: 901, Enabled: true}).Error)
		}
	}
	model.InvalidatePricingCache()

	for _, tc := range []struct {
		name, model, group, billing, field, wantPrice string
	}{
		{"image in another selectable group", "gpt-image-2", "生图", "per_image", "image_price", "¥0.010000"},
		{"valid zero group ratio", "gpt-image-2", "生图免费", "per_image", "image_price", "¥0.000000"},
		{"Gemini per request", "price-gemini", "Gemini按次", "per_request", "request_price", "¥0.010000"},
		{"Gemini group alias and caller discount", "price-gemini", "Gemini按量", "per_token", "input_per_1m", "¥0.150000"},
		{"ElevenLabs characters", "eleven-v4", "语音", "per_character", "input_per_1k_characters", "¥0.240900"},
		{"site speech alias characters", "tts-1", "语音", "per_character", "input_per_1k_characters", "¥0.120450"},
		{"unmapped OpenAI speech has no proven unit", "gpt-4o-mini-tts", "语音", "unit_uncertain", "billing", "unit_uncertain"},
		{"other TTS has no proven unit", "other-tts", "语音", "unit_uncertain", "billing", "unit_uncertain"},
		{"misspelled eleven name matches the same version", "elevenflash2.5", "语音", "per_character", "input_per_1k_characters", "¥0.120450"},
		{"metadata proves characters but not free output", "metadata-char-tts", "语音", "per_character", "input_per_1k_characters", "¥0.004000"},
		{"ordinary request price", "plain-paid", "对话", "per_request", "request_price", "¥0.040000"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := common.Marshal(map[string]any{"model": tc.model, "group": tc.group})
			require.NoError(t, err)
			result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, raw)
			require.NoError(t, err)
			payload := result.ModelContent.(map[string]any)
			require.Equal(t, true, payload["ok"])
			data := payload["data"].(map[string]any)
			items := data["items"].([]map[string]any)
			require.Len(t, items, 1)
			assert.Equal(t, tc.group, items[0]["group"])
			assert.Equal(t, tc.billing, items[0]["billing"])
			assert.Equal(t, tc.wantPrice, items[0][tc.field])
			assert.Equal(t, false, data["has_more"])
			if tc.billing == "per_character" {
				assert.NotContains(t, items[0], "output_per_1m")
				if tc.model == "metadata-char-tts" {
					assert.NotContains(t, items[0]["note"], "输出音频不另收费")
				} else {
					assert.Contains(t, items[0]["note"], "输出音频不另收费")
				}
			}
			if tc.billing == "unit_uncertain" {
				assert.NotContains(t, items[0], "input_per_1m")
				assert.NotContains(t, items[0], "input_per_1k_characters")
				assert.NotContains(t, items[0], "output_per_1m")
				assert.NotContains(t, items[0]["note"], "输出音频不另收费")
			}
			if tc.group == "Gemini按量" {
				assert.Equal(t, "¥0.750000", items[0]["output_per_1m"])
			}
			encoded, err := common.Marshal(result.ModelContent)
			require.NoError(t, err)
			assert.NotContains(t, string(encoded), "price-gemini-token-internal")
		})
	}

	t.Run("a misspelled name quotes the real version and says so", func(t *testing.T) {
		result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"elevenflash2.5","group":"语音"}`))
		require.NoError(t, err)
		data := result.ModelContent.(map[string]any)["data"].(map[string]any)
		items := data["items"].([]map[string]any)
		require.Len(t, items, 1)
		assert.Equal(t, "eleven-flash-v2.5", items[0]["model"])
		assert.Equal(t, "spelling", data["name_match"])
		assert.Equal(t, "elevenflash2.5", data["requested_model"])
	})

	t.Run("unknown name lists close real names instead of dead-ending", func(t *testing.T) {
		result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"elevenflash9"}`))
		require.NoError(t, err)
		payload := result.ModelContent.(map[string]any)
		require.Equal(t, false, payload["ok"])
		assert.Equal(t, "model_not_found", payload["error"])
		assert.Contains(t, payload["candidates"], "eleven-flash-v2.5")
		assert.NotContains(t, payload["candidates"], "plain-paid")
	})

	t.Run("omitted group reports reachable image and multiple Gemini prices", func(t *testing.T) {
		result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"gpt-image-2"}`))
		require.NoError(t, err)
		payload := result.ModelContent.(map[string]any)
		require.Equal(t, true, payload["ok"])
		data := payload["data"].(map[string]any)
		assert.Len(t, data["items"], 2)

		result, err = executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"price-gemini"}`))
		require.NoError(t, err)
		data = result.ModelContent.(map[string]any)["data"].(map[string]any)
		items := data["items"].([]map[string]any)
		require.Len(t, items, 3)
		assert.Equal(t, "对话", items[0]["group"])
		assert.Equal(t, "per_request", items[0]["billing"])
		assert.Equal(t, "Gemini按次", items[1]["group"])
		assert.Equal(t, "Gemini按量", items[2]["group"])
		assert.Equal(t, "per_token", items[2]["billing"])

		result, err = executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"price-gemini","limit":1}`))
		require.NoError(t, err)
		data = result.ModelContent.(map[string]any)["data"].(map[string]any)
		assert.Len(t, data["items"], 1)
		assert.Equal(t, true, data["has_more"])
	})

	t.Run("private and automatic groups cannot be selected", func(t *testing.T) {
		for _, group := range []string{"内部", "auto"} {
			raw, err := common.Marshal(map[string]string{"model": "private-only-model", "group": group})
			require.NoError(t, err)
			_, err = executeGetPrice(context.Background(), toolEnv{UserID: 41}, raw)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "不能选择")
		}
		result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"private-only-model"}`))
		require.NoError(t, err)
		assert.Equal(t, false, result.ModelContent.(map[string]any)["ok"])
	})

	t.Run("dynamic price never becomes a fixed quote", func(t *testing.T) {
		result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"price-dynamic"}`))
		require.NoError(t, err)
		items := result.ModelContent.(map[string]any)["data"].(map[string]any)["items"].([]map[string]any)
		require.Len(t, items, 1)
		assert.Equal(t, "dynamic", items[0]["billing"])
		assert.NotContains(t, items[0], "request_price")
		assert.NotContains(t, items[0], "input_per_1m")
	})

	t.Run("group expression alias overrides public fixed price without exposing identity", func(t *testing.T) {
		for _, tc := range []struct{ group, wantBilling string }{{"对话", "per_request"}, {"Gemini按量", "dynamic"}} {
			raw, err := common.Marshal(map[string]string{"model": "price-alias-dynamic", "group": tc.group})
			require.NoError(t, err)
			result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, raw)
			require.NoError(t, err)
			items := result.ModelContent.(map[string]any)["data"].(map[string]any)["items"].([]map[string]any)
			require.Len(t, items, 1)
			assert.Equal(t, tc.wantBilling, items[0]["billing"])
			if tc.wantBilling == "dynamic" {
				assert.NotContains(t, items[0], "request_price")
				assert.NotContains(t, items[0], "input_per_1m")
			}
			encoded, err := common.Marshal(result.ModelContent)
			require.NoError(t, err)
			assert.NotContains(t, string(encoded), "dynamic-billing-internal")
		}
	})

	t.Run("account read failure does not silently use default prices", func(t *testing.T) {
		_, err := executeGetPrice(context.Background(), toolEnv{UserID: 9999}, json.RawMessage(`{"model":"price-gemini"}`))
		require.Error(t, err)
		assert.Contains(t, err.Error(), "无法确认")
	})

	t.Run("natural model labels preserve exact model and group pagination", func(t *testing.T) {
		for _, query := range []string{" _--\t", "\u3000__ - "} {
			raw, err := common.Marshal(map[string]string{"model": query})
			require.NoError(t, err)
			_, err = executeGetPrice(context.Background(), toolEnv{UserID: 41}, raw)
			require.Error(t, err, "separator-only labels must not match the entire catalog")
		}
		for _, tc := range []struct{ query, model, group string }{
			{"Gemini 3.8 Flash", "gemini-3.8-flash", "Gemini按量"},
			{" GEMINI\u30003.8\tFLASH ", "gemini-3.8-flash", "Gemini按量"},
			{"gemini_3.8_flash", "gemini-3.8-flash", "Gemini按量"},
			{"GPT Image 2", "gpt-image-2", "生图"},
			{"gpt_image_2", "gpt-image-2", "生图"},
			{"Gemini 3.80 Flash", "gemini-3.80-flash", "Gemini按次"},
			{"Gemini 38 Flash", "gemini-38-flash", "Gemini按次"},
		} {
			raw, err := common.Marshal(map[string]string{"model": tc.query, "group": tc.group})
			require.NoError(t, err)
			result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, raw)
			require.NoError(t, err)
			payload := result.ModelContent.(map[string]any)
			require.Equal(t, true, payload["ok"], tc.query)
			items := payload["data"].(map[string]any)["items"].([]map[string]any)
			require.Len(t, items, 1, tc.query)
			assert.Equal(t, tc.model, items[0]["model"], tc.query)
			if tc.group == "Gemini按量" {
				assert.Equal(t, "per_token", items[0]["billing"])
				assert.Equal(t, "¥0.150000", items[0]["input_per_1m"])
			}
		}
		result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"Gemini 3.8 Flash","limit":2}`))
		require.NoError(t, err)
		payload := result.ModelContent.(map[string]any)
		require.Equal(t, true, payload["ok"])
		data := payload["data"].(map[string]any)
		items := data["items"].([]map[string]any)
		require.Len(t, items, 2)
		assert.Equal(t, true, data["has_more"])
		assert.Equal(t, "对话", items[0]["group"])
		assert.Equal(t, "Gemini按次", items[1]["group"])
		for _, item := range items {
			assert.Equal(t, "gemini-3.8-flash", item["model"])
		}
	})

	t.Run("partial labels do not substitute another numeric version", func(t *testing.T) {
		result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, json.RawMessage(`{"model":"Gemini 3.8","group":"Gemini按次"}`))
		require.NoError(t, err)
		payload := result.ModelContent.(map[string]any)
		require.Equal(t, true, payload["ok"])
		items := payload["data"].(map[string]any)["items"].([]map[string]any)
		require.Len(t, items, 2)
		for _, item := range items {
			assert.Contains(t, []string{"gemini-3.8-flash", "gemini-3.8-flash-high"}, item["model"])
		}
		// If this group's version 2 route disappears, 2.5 and 20 are not
		// replacements for a user explicitly asking about version 2.
		condition := map[string]any{"model": "gpt-image-2", "group": "生图"}
		require.NoError(t, db.Model(&model.Ability{}).Where(condition).Update("enabled", false).Error)
		model.InvalidatePricingCache()
		t.Cleanup(func() {
			require.NoError(t, db.Model(&model.Ability{}).Where(condition).Update("enabled", true).Error)
			model.InvalidatePricingCache()
		})
		for _, query := range []string{"GPT Image 2", "GPT Image 2.1", "Gemini 3.9 Flash"} {
			raw, err := common.Marshal(map[string]string{"model": query, "group": "生图"})
			require.NoError(t, err)
			result, err := executeGetPrice(context.Background(), toolEnv{UserID: 41}, raw)
			require.NoError(t, err)
			assert.Equal(t, false, result.ModelContent.(map[string]any)["ok"], query)
		}
	})
}
