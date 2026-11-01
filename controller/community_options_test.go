package controller

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func rejectedCommunityOption(t *testing.T, key, value string) {
	t.Helper()
	payload, err := json.Marshal(OptionUpdateRequest{Key: key, Value: value})
	require.NoError(t, err)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = httptest.NewRequest(http.MethodPut, "/api/option/", bytes.NewReader(payload))
	UpdateOption(context)
	var result struct {
		Success bool `json:"success"`
	}
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &result))
	assert.False(t, result.Success)
}

func TestCommunityOptionsRejectInvalidCheckinRangeWithoutChangingIt(t *testing.T) {
	setting := operation_setting.GetCheckinSetting()
	previous := *setting
	*setting = operation_setting.CheckinSetting{Enabled: true, MinQuota: 2500, MaxQuota: 2500}
	t.Cleanup(func() { *setting = previous })
	before := *setting
	for _, test := range []struct{ key, value string }{
		{"checkin_setting.min_quota", "0"},
		{"checkin_setting.max_quota", "2499"},
		{"checkin_setting.max_quota", strconv.Itoa(common.MaxQuota)},
		{"checkin_setting.min_quota", "1.5"},
		{"checkin_setting.enabled", "invalid"},
	} {
		t.Run(test.key+"/"+test.value, func(t *testing.T) {
			rejectedCommunityOption(t, test.key, test.value)
			assert.Equal(t, before, *setting)
		})
	}
}

func TestCommunityOptionsRejectInvalidReferralAmounts(t *testing.T) {
	for _, test := range []struct{ key, value string }{
		{"QuotaForInviter", "-1"},
		{"QuotaForInvitee", strconv.Itoa(common.MaxQuota)},
		{"QuotaForNewUser", "not-a-number"},
	} {
		t.Run(test.key, func(t *testing.T) {
			rejectedCommunityOption(t, test.key, test.value)
		})
	}
}

func TestCommunityOptionsKeepEmailRestrictionVerified(t *testing.T) {
	setupQQRegistrationPolicy(t)
	rejectedCommunityOption(t, "EmailVerificationEnabled", "false")
	assert.True(t, common.EmailVerificationEnabled)
	common.EmailDomainRestrictionEnabled = false
	common.EmailVerificationEnabled = false
	rejectedCommunityOption(t, "EmailDomainRestrictionEnabled", "true")
	assert.False(t, common.EmailDomainRestrictionEnabled)
}
