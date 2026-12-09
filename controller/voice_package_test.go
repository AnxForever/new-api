package controller

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNormalizeVoiceInviteEmailAcceptsOnePlainAddress(t *testing.T) {
	email, err := normalizeVoiceInviteEmail("  Member@Example.COM ")
	require.NoError(t, err)
	assert.Equal(t, "member@example.com", email)

	for _, invalid := range []string{
		"",
		"not-an-email",
		"member@",
		"member@host",
		"mémber@example.com",
		"Member <member@example.com>",
		strings.Repeat("a", 250) + "@example.com",
	} {
		_, err := normalizeVoiceInviteEmail(invalid)
		assert.Error(t, err, invalid)
	}
}
