package controller

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/oauth"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func setupQQRegistrationPolicy(t *testing.T) {
	t.Helper()
	register, passwordRegister := common.RegisterEnabled, common.PasswordRegisterEnabled
	verify, restrict, alias := common.EmailVerificationEnabled, common.EmailDomainRestrictionEnabled, common.EmailAliasRestrictionEnabled
	domains := common.EmailDomainWhitelist
	invitation, defaultToken := common.RegisterInvitationCodeEnabled, constant.GenerateDefaultToken
	newUser, inviter, invitee := common.QuotaForNewUser, common.QuotaForInviter, common.QuotaForInvitee
	common.RegisterEnabled, common.PasswordRegisterEnabled = true, true
	common.EmailVerificationEnabled, common.EmailDomainRestrictionEnabled = true, true
	common.EmailAliasRestrictionEnabled = false
	common.EmailDomainWhitelist = []string{"qq.com"}
	common.RegisterInvitationCodeEnabled, constant.GenerateDefaultToken = false, false
	common.QuotaForNewUser, common.QuotaForInviter, common.QuotaForInvitee = 0, 0, 0
	t.Cleanup(func() {
		common.RegisterEnabled, common.PasswordRegisterEnabled = register, passwordRegister
		common.EmailVerificationEnabled, common.EmailDomainRestrictionEnabled, common.EmailAliasRestrictionEnabled = verify, restrict, alias
		common.EmailDomainWhitelist = domains
		common.RegisterInvitationCodeEnabled, constant.GenerateDefaultToken = invitation, defaultToken
		common.QuotaForNewUser, common.QuotaForInviter, common.QuotaForInvitee = newUser, inviter, invitee
	})
}

func performQQRegistration(t *testing.T, username, email, code string) bool {
	t.Helper()
	payload, err := json.Marshal(map[string]string{
		"username": username, "email": email,
		"password": "StrongPassword123!", "verification_code": code,
	})
	require.NoError(t, err)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = httptest.NewRequest(http.MethodPost, "/api/user/register", bytes.NewReader(payload))
	context.Request.Header.Set("Content-Type", "application/json")
	Register(context)
	var result struct {
		Success bool `json:"success"`
	}
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &result), response.Body.String())
	return result.Success
}

func TestQQRegistrationRejectsPreviouslyVerifiedOtherDomain(t *testing.T) {
	db := setupManageUserTestDB(t)
	setupQQRegistrationPolicy(t)
	email := "previously-verified@gmail.com"
	common.RegisterVerificationCodeWithKey(email, "654321", common.EmailVerificationPurpose)
	t.Cleanup(func() { common.DeleteKey(email, common.EmailVerificationPurpose) })

	assert.False(t, performQQRegistration(t, "blocked-domain", email, "654321"))
	var count int64
	require.NoError(t, db.Model(&model.User{}).Where("username = ?", "blocked-domain").Count(&count).Error)
	assert.Zero(t, count, "changing the domain allowlist must invalidate old registration eligibility")
}

func TestQQRegistrationAcceptsVerifiedNormalizedAddress(t *testing.T) {
	db := setupManageUserTestDB(t)
	setupQQRegistrationPolicy(t)
	email := "qq.alias@qq.com"
	common.RegisterVerificationCodeWithKey(email, "123456", common.EmailVerificationPurpose)
	t.Cleanup(func() { common.DeleteKey(email, common.EmailVerificationPurpose) })

	require.True(t, performQQRegistration(t, "verified-qq", "  QQ.Alias@QQ.COM  ", "123456"))
	var user model.User
	require.NoError(t, db.Where("username = ?", "verified-qq").First(&user).Error)
	assert.Equal(t, email, user.Email)
	assert.Equal(t, common.RoleCommonUser, user.Role)
}

func TestQQRegistrationRejectsMissingAndIncorrectVerification(t *testing.T) {
	db := setupManageUserTestDB(t)
	setupQQRegistrationPolicy(t)
	email := "100100@qq.com"
	common.RegisterVerificationCodeWithKey(email, "123456", common.EmailVerificationPurpose)
	t.Cleanup(func() { common.DeleteKey(email, common.EmailVerificationPurpose) })

	assert.False(t, performQQRegistration(t, "missing-verification", email, ""))
	assert.False(t, performQQRegistration(t, "wrong-verification", email, "654321"))
	var count int64
	require.NoError(t, db.Model(&model.User{}).Count(&count).Error)
	assert.Zero(t, count)
}

func TestQQRegistrationRequiresVerificationForLegacyRestrictedOptions(t *testing.T) {
	db := setupManageUserTestDB(t)
	setupQQRegistrationPolicy(t)
	common.EmailVerificationEnabled = false
	email := "legacy-policy@qq.com"
	assert.False(t, performQQRegistration(t, "legacy-policy", email, ""))
	common.RegisterVerificationCodeWithKey(email, "123456", common.EmailVerificationPurpose)
	t.Cleanup(func() { common.DeleteKey(email, common.EmailVerificationPurpose) })
	require.True(t, performQQRegistration(t, "legacy-policy", email, "123456"))
	var user model.User
	require.NoError(t, db.Where("username = ?", "legacy-policy").First(&user).Error)
	assert.Equal(t, email, user.Email)
}

func TestQQRegistrationBlocksNewOAuthAccountsButKeepsExistingLogin(t *testing.T) {
	db := setupManageUserTestDB(t)
	setupQQRegistrationPolicy(t)
	existing := model.User{
		Username: "existing-oauth", Password: "password", GitHubId: "1001",
		Email: "existing@gmail.com", Role: common.RoleCommonUser, Status: common.UserStatusEnabled,
	}
	require.NoError(t, db.Create(&existing).Error)
	context, _ := gin.CreateTestContext(httptest.NewRecorder())
	provider := &oauth.GitHubProvider{}

	user, _, err := findOrCreateOAuthUser(context, provider, &oauth.OAuthUser{ProviderUserID: "1001"}, &oauth.OAuthToken{}, "")
	require.NoError(t, err)
	assert.Equal(t, existing.Id, user.Id)
	user, _, err = findOrCreateOAuthUser(context, provider, &oauth.OAuthUser{ProviderUserID: "1002", Email: "new@qq.com"}, &oauth.OAuthToken{}, "")
	assert.Nil(t, user)
	assert.IsType(t, &OAuthRegistrationRestrictedError{}, err)
	var count int64
	require.NoError(t, db.Model(&model.User{}).Count(&count).Error)
	assert.EqualValues(t, 1, count)
}
