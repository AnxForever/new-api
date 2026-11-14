package controller

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/system_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/stripe/stripe-go/v81"
)

func TestPaymentReturnPathUsesDefaultDashboardRoutes(t *testing.T) {
	previousAddress := system_setting.ServerAddress
	system_setting.ServerAddress = "https://dashboard.example.com/"
	t.Cleanup(func() { system_setting.ServerAddress = previousAddress })

	assert.Equal(
		t,
		"https://dashboard.example.com/wallet?show_history=true",
		paymentReturnPath("/wallet?show_history=true"),
	)
	assert.Equal(
		t,
		"https://dashboard.example.com/usage-logs",
		paymentReturnPath("/usage-logs"),
	)
}

func TestEpayDefaultReturnShowsWalletWithoutCrediting(t *testing.T) {
	db, user := setupAssistantTest(t)
	require.NoError(t, db.AutoMigrate(&model.TopUp{}))
	previousAddress := system_setting.ServerAddress
	previousCallback := operation_setting.CustomCallbackAddress
	previousPayAddress, previousID, previousKey := operation_setting.PayAddress, operation_setting.EpayId, operation_setting.EpayKey
	previousMethods := operation_setting.PayMethods
	previousPrice, previousMin := operation_setting.Price, operation_setting.MinTopUp
	previousDisplay := operation_setting.GetGeneralSetting().QuotaDisplayType
	previousDiscount := operation_setting.GetPaymentSetting().AmountDiscount
	previousQuota := common.QuotaPerUnit
	previousRatio := common.TopupGroupRatio2JSONString()
	t.Cleanup(func() {
		system_setting.ServerAddress = previousAddress
		operation_setting.CustomCallbackAddress = previousCallback
		operation_setting.PayAddress, operation_setting.EpayId, operation_setting.EpayKey = previousPayAddress, previousID, previousKey
		operation_setting.PayMethods = previousMethods
		operation_setting.Price, operation_setting.MinTopUp = previousPrice, previousMin
		operation_setting.GetGeneralSetting().QuotaDisplayType = previousDisplay
		operation_setting.GetPaymentSetting().AmountDiscount = previousDiscount
		common.QuotaPerUnit = previousQuota
		require.NoError(t, common.UpdateTopupGroupRatioByJSONString(previousRatio))
	})
	system_setting.ServerAddress = "https://dashboard.example.invalid/"
	operation_setting.CustomCallbackAddress = "https://callback.example.invalid"
	operation_setting.PayAddress, operation_setting.EpayId, operation_setting.EpayKey = "https://payment.example.invalid", "fixture-merchant", "fixture-signing-key"
	operation_setting.PayMethods = []map[string]string{{"type": "alipay"}}
	operation_setting.Price, operation_setting.MinTopUp = 1, 1
	operation_setting.GetGeneralSetting().QuotaDisplayType = operation_setting.QuotaDisplayTypeUSD
	operation_setting.GetPaymentSetting().AmountDiscount = nil
	common.QuotaPerUnit = 500000
	require.NoError(t, common.UpdateTopupGroupRatioByJSONString(`{"default":1}`))

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Set("id", user.Id)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/user/pay?pay=success&trade_status=TRADE_SUCCESS", strings.NewReader(
		`{"amount":2,"payment_method":"alipay","return_url":"https://untrusted.example.invalid/paid","status":"success"}`))
	c.Request.Header.Set("Content-Type", "application/json")
	RequestEpay(c)
	require.Equal(t, http.StatusOK, recorder.Code, recorder.Body.String())
	var response struct {
		Message string            `json:"message"`
		Data    map[string]string `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.Equal(t, "success", response.Message)
	returnURL, err := url.Parse(response.Data["return_url"])
	require.NoError(t, err)
	assert.Equal(t, "https", returnURL.Scheme)
	assert.Equal(t, "dashboard.example.invalid", returnURL.Host)
	assert.Equal(t, "/wallet", returnURL.Path)
	assert.Equal(t, "true", returnURL.Query().Get("show_history"))
	assert.Equal(t, "https://callback.example.invalid/api/user/epay/notify", response.Data["notify_url"], "return navigation must not change the notification endpoint")

	order := model.GetTopUpByTradeNo(response.Data["out_trade_no"])
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusPending, order.Status)
	assert.Zero(t, order.CompleteTime)
	storedUser, err := model.GetUserById(user.Id, false)
	require.NoError(t, err)
	assert.Equal(t, user.Quota, storedUser.Quota)

	// The wallet's authoritative read remains pending even when the browser
	// return URL claims success. Only the existing verified notification can
	// complete the order and credit the wallet.
	read := httptest.NewRecorder()
	readContext, _ := gin.CreateTestContext(read)
	readContext.Set("id", user.Id)
	readContext.Request = httptest.NewRequest(http.MethodGet, "/api/user/topup/self?show_history=true&pay=success&trade_status=TRADE_SUCCESS", nil)
	GetUserTopUps(readContext)
	require.Equal(t, http.StatusOK, read.Code)
	assert.Contains(t, read.Body.String(), `"status":"pending"`)
	order = model.GetTopUpByTradeNo(order.TradeNo)
	require.NotNil(t, order)
	assert.Equal(t, common.TopUpStatusPending, order.Status)
	assert.Zero(t, order.CompleteTime)
	storedUser, err = model.GetUserById(user.Id, false)
	require.NoError(t, err)
	assert.Equal(t, user.Quota, storedUser.Quota)
}

func TestStripeCheckoutReturnDefaultsAndOverrides(t *testing.T) {
	previousAddress := system_setting.ServerAddress
	previousSecret, previousPrice := setting.StripeApiSecret, setting.StripePriceId
	previousKey, previousBackend := stripe.Key, stripe.GetBackend(stripe.APIBackend)
	captures := make(chan url.Values, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		assert.Equal(t, http.MethodPost, request.Method)
		assert.Equal(t, "/v1/checkout/sessions", request.URL.Path)
		if err := request.ParseForm(); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		captures <- request.PostForm
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"cs_fixture","object":"checkout.session","url":"https://payment.example.invalid/checkout"}`))
	}))
	t.Cleanup(server.Close)
	t.Cleanup(func() {
		system_setting.ServerAddress = previousAddress
		setting.StripeApiSecret, setting.StripePriceId = previousSecret, previousPrice
		stripe.Key = previousKey
		stripe.SetBackend(stripe.APIBackend, previousBackend)
	})
	system_setting.ServerAddress = "https://dashboard.example.invalid/"
	setting.StripeApiSecret, setting.StripePriceId = "sk_test_return_fixture", "price_fixture"
	stripe.SetBackend(stripe.APIBackend, stripe.GetBackendWithConfig(stripe.APIBackend, &stripe.BackendConfig{
		URL: stripe.String(server.URL), HTTPClient: server.Client(), MaxNetworkRetries: stripe.Int64(0),
	}))
	for _, tc := range []struct {
		name, success, cancel, wantSuccess, wantCancel string
	}{
		{"defaults", "", "", "https://dashboard.example.invalid/wallet?show_history=true", "https://dashboard.example.invalid/wallet"},
		{"explicit success", "https://dashboard.example.invalid/custom-success?flow=existing", "", "https://dashboard.example.invalid/custom-success?flow=existing", "https://dashboard.example.invalid/wallet"},
		{"explicit both", "https://dashboard.example.invalid/existing-success", "https://dashboard.example.invalid/existing-cancel", "https://dashboard.example.invalid/existing-success", "https://dashboard.example.invalid/existing-cancel"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			link, err := genStripeLink("fixture-reference", "", "", 2, tc.success, tc.cancel)
			require.NoError(t, err)
			assert.Equal(t, "https://payment.example.invalid/checkout", link)
			params := <-captures
			assert.Equal(t, tc.wantSuccess, params.Get("success_url"))
			assert.Equal(t, tc.wantCancel, params.Get("cancel_url"))
			assert.Equal(t, "fixture-reference", params.Get("client_reference_id"))
			assert.Equal(t, "price_fixture", params.Get("line_items[0][price]"))
			assert.Equal(t, "2", params.Get("line_items[0][quantity]"))
		})
	}
}
