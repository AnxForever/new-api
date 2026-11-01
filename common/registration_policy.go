package common

import (
	"errors"
	"strings"
)

// RegistrationEmailVerificationRequired keeps a domain-restricted signup from
// accepting an unverified address, including when older persisted options differ.
func RegistrationEmailVerificationRequired() bool {
	return EmailVerificationEnabled || EmailDomainRestrictionEnabled
}

// OAuthRegistrationAllowed only controls account creation. Existing users can
// continue to sign in or bind providers after completing the registration flow.
func OAuthRegistrationAllowed() bool {
	return RegisterEnabled && !RegistrationEmailVerificationRequired() && !RegisterInvitationCodeEnabled
}

// ValidateRegistrationEmail is shared by verification delivery and registration,
// so an earlier verification code cannot bypass a changed domain policy.
func ValidateRegistrationEmail(email string) error {
	email = strings.TrimSpace(email)
	if err := Validate.Var(email, "required,email"); err != nil {
		return errors.New("无效的邮箱地址")
	}
	parts := strings.Split(email, "@")
	if len(parts) != 2 {
		return errors.New("无效的邮箱地址")
	}
	if EmailDomainRestrictionEnabled {
		allowed := false
		for _, domain := range EmailDomainWhitelist {
			if strings.EqualFold(parts[1], strings.TrimSpace(domain)) {
				allowed = true
				break
			}
		}
		if !allowed {
			return errors.New("The administrator has enabled the email domain name whitelist, and your email address is not allowed due to special symbols or it's not in the whitelist.")
		}
	}
	if EmailAliasRestrictionEnabled && strings.ContainsAny(parts[0], "+.") {
		return errors.New("管理员已启用邮箱地址别名限制，您的邮箱地址由于包含特殊符号而被拒绝。")
	}
	return nil
}
