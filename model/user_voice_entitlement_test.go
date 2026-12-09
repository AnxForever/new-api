package model

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestActiveVoiceEntitlementHonorsExpiry(t *testing.T) {
	useOfficialCloneDB(t)
	require.NoError(t, DB.AutoMigrate(&UserVoiceEntitlement{}))
	require.NoError(t, DB.Create(&UserVoiceEntitlement{
		UserId: 7, TokenId: 1, QuotaLimit: 1000, CloneSlotLimit: 2,
		ExpiresAt: time.Now().Add(time.Hour).Unix(), Enabled: true,
	}).Error)

	active, err := GetActiveVoiceEntitlement(7)
	require.NoError(t, err)
	require.NotNil(t, active)
	assert.Equal(t, 2, active.CloneSlotLimit)

	require.NoError(t, DB.Model(&UserVoiceEntitlement{}).Where("user_id = ?", 7).
		Update("expires_at", time.Now().Add(-time.Hour).Unix()).Error)
	expired, err := GetActiveVoiceEntitlement(7)
	require.NoError(t, err)
	assert.Nil(t, expired)
}

func TestOfficialCloneLookupsStayInTheirGroup(t *testing.T) {
	useOfficialCloneDB(t)
	for _, voice := range []UserVoice{
		{UserId: 7, VoiceId: "fish-named", VoiceName: "Same name", Engine: VoiceEngineOfficial, Status: VoiceStatusDone},
		{UserId: 7, VoiceId: "eleven-named", VoiceName: "Same name", Engine: VoiceEngineOfficial, Group: ElevenLabsCloneGroup, Status: VoiceStatusDone},
	} {
		require.NoError(t, DB.Create(&voice).Error)
	}

	fish, err := GetUserVoiceByNameForGroup(7, "Same name", OfficialCloneGroup)
	require.NoError(t, err)
	require.NotNil(t, fish)
	assert.Equal(t, "fish-named", fish.VoiceId)

	eleven, err := GetUserVoiceByNameForGroup(7, "Same name", ElevenLabsCloneGroup)
	require.NoError(t, err)
	require.NotNil(t, eleven)
	assert.Equal(t, "eleven-named", eleven.VoiceId)

	_, _, err = ResolveUserVoiceForGroup(7, "eleven-named", false, OfficialCloneGroup)
	require.ErrorIs(t, err, ErrOfficialCloneWrongGroup)

	names, err := ListUsableVoiceNames(7, ElevenLabsCloneGroup, 3)
	require.NoError(t, err)
	assert.Equal(t, []string{"Same name"}, names)
}

func TestCountOfficialClonesForGroupSeparatesPrivateAccount(t *testing.T) {
	useOfficialCloneDB(t)
	for _, voice := range []UserVoice{
		{UserId: 7, VoiceId: "official-legacy", Engine: VoiceEngineOfficial, Status: VoiceStatusDone},
		{UserId: 7, VoiceId: "private-one", Engine: VoiceEngineOfficial, Group: ElevenLabsCloneGroup, Status: VoiceStatusDone},
		{UserId: 7, VoiceId: "private-two", Engine: VoiceEngineOfficial, Group: ElevenLabsCloneGroup, Status: VoiceStatusStowed},
	} {
		require.NoError(t, DB.Create(&voice).Error)
	}

	official, err := CountOfficialClonesForGroup(7, OfficialCloneGroup)
	require.NoError(t, err)
	assert.Equal(t, int64(1), official)

	private, err := CountOfficialClonesForGroup(7, ElevenLabsCloneGroup)
	require.NoError(t, err)
	assert.Equal(t, int64(2), private)
}
