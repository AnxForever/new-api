package common

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestRegistrationEmailPolicyMatchesExactDomains(t *testing.T) {
	previousRestriction, previousAlias := EmailDomainRestrictionEnabled, EmailAliasRestrictionEnabled
	previousDomains := EmailDomainWhitelist
	EmailDomainRestrictionEnabled, EmailAliasRestrictionEnabled = true, false
	EmailDomainWhitelist = []string{" QQ.COM "}
	t.Cleanup(func() {
		EmailDomainRestrictionEnabled, EmailAliasRestrictionEnabled = previousRestriction, previousAlias
		EmailDomainWhitelist = previousDomains
	})

	for _, test := range []struct {
		email   string
		allowed bool
	}{
		{"123456@qq.com", true},
		{"  member.alias@QQ.COM  ", true},
		{"member@qq.com.attacker.test", false},
		{"member@mail.qq.com", false},
		{"member@foxmail.com", false},
		{"member@gmail.com", false},
		{"member@@qq.com", false},
		{"", false},
	} {
		t.Run(test.email, func(t *testing.T) {
			assert.Equal(t, test.allowed, ValidateRegistrationEmail(test.email) == nil)
		})
	}
}

func TestRegistrationEmailPolicyPreservesAliasRestriction(t *testing.T) {
	previousRestriction, previousAlias := EmailDomainRestrictionEnabled, EmailAliasRestrictionEnabled
	previousDomains := EmailDomainWhitelist
	EmailDomainRestrictionEnabled, EmailAliasRestrictionEnabled = true, true
	EmailDomainWhitelist = []string{"qq.com"}
	t.Cleanup(func() {
		EmailDomainRestrictionEnabled, EmailAliasRestrictionEnabled = previousRestriction, previousAlias
		EmailDomainWhitelist = previousDomains
	})
	assert.Error(t, ValidateRegistrationEmail("member.alias@qq.com"))
	assert.Error(t, ValidateRegistrationEmail("member+alias@qq.com"))
	assert.NoError(t, ValidateRegistrationEmail("123456@qq.com"))
}
