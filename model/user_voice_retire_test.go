package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func userVoiceEngine(t *testing.T, voiceId string) string {
	t.Helper()
	var voice UserVoice
	require.NoError(t, DB.Where("voice_id = ?", voiceId).First(&voice).Error)
	return voice.Engine
}

// The MiniMax-era rows are identified by a missing engine and a missing
// upstream id, never by a date, because several of them were cloned after the
// first official voice. Rows written by either official path or by today's
// third-party clone must survive the migration untouched.
func TestMigrateRetireLegacyUserVoicesMarksOnlyEngineLessRows(t *testing.T) {
	useUserVoiceDB(t)
	for _, row := range []UserVoice{
		{UserId: 1, VoiceId: "legacy-early", Status: "done", CreatedAt: 1795053000},
		{UserId: 1, VoiceId: "legacy-late", Status: "done", CreatedAt: 1795276114},
		{UserId: 1, VoiceId: "official", Status: "done", Engine: VoiceEngineOfficial, UpstreamVoiceId: "up-1", CreatedAt: 1795053855},
		{UserId: 1, VoiceId: "standard", Status: "done", Engine: VoiceEngineStandard, CreatedAt: 1795300000},
		{UserId: 1, VoiceId: "legacy-with-upstream", Status: "done", UpstreamVoiceId: "up-2", CreatedAt: 1795053001},
	} {
		require.NoError(t, DB.Create(&row).Error)
	}

	require.NoError(t, migrateRetireLegacyUserVoices(DB))

	assert.Equal(t, VoiceEngineRetired, userVoiceEngine(t, "legacy-early"))
	assert.Equal(t, VoiceEngineRetired, userVoiceEngine(t, "legacy-late"), "a late-created legacy row is retired too")
	assert.Equal(t, VoiceEngineOfficial, userVoiceEngine(t, "official"))
	assert.Equal(t, VoiceEngineStandard, userVoiceEngine(t, "standard"))
	assert.Equal(t, "", userVoiceEngine(t, "legacy-with-upstream"))

	// A restart must not rewrite anything: the migration runs on every boot.
	require.NoError(t, migrateRetireLegacyUserVoices(DB))
	assert.Equal(t, VoiceEngineRetired, userVoiceEngine(t, "legacy-early"))
	assert.Equal(t, VoiceEngineStandard, userVoiceEngine(t, "standard"))
}

func TestRetiredVoiceCannotSpeakAndAliasSkipsIt(t *testing.T) {
	useUserVoiceDB(t)
	for _, row := range []UserVoice{
		{UserId: 7, VoiceId: "retired", Status: "done", Engine: VoiceEngineRetired, CreatedAt: 1795053000},
		{UserId: 7, VoiceId: "usable", Status: "done", Engine: VoiceEngineStandard, CreatedAt: 1795100000},
	} {
		require.NoError(t, DB.Create(&row).Error)
	}

	_, _, err := ResolveUserVoiceForGroup(7, "retired", false, "")
	assert.ErrorIs(t, err, ErrUserVoiceRetired)

	// my-clone must skip the retired row even though it was a finished clone.
	record, err := GetPreferredUserVoice(7)
	require.NoError(t, err)
	require.NotNil(t, record)
	assert.Equal(t, "usable", record.VoiceId)

	resolved, upstream, err := ResolveUserVoiceForGroup(7, "my-clone", false, "")
	require.NoError(t, err)
	assert.Equal(t, "usable", resolved)
	assert.Equal(t, "usable", upstream)
}

// A user whose only finished clones are retired rows must see the "clone one
// first" message rather than being pointed at a dead id.
func TestAliasWithOnlyRetiredClonesAsksForANewClone(t *testing.T) {
	useUserVoiceDB(t)
	require.NoError(t, DB.Create(&UserVoice{UserId: 7, VoiceId: "retired", Status: "done", Engine: VoiceEngineRetired}).Error)

	_, _, err := ResolveUserVoiceForGroup(7, "my-clone", false, "")
	assert.ErrorIs(t, err, ErrNoUsableUserClone)
}
