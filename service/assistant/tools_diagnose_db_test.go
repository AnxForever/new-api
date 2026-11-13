package assistant

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/glebarez/sqlite"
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
