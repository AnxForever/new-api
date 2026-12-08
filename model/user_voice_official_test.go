package model

import (
	"errors"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func useOfficialCloneDB(t *testing.T) {
	t.Helper()
	useUserVoiceDB(t)
	// Members of a running voice package are exempt from the idle stow.
	require.NoError(t, DB.AutoMigrate(&VoiceCloneOp{}, &VoiceTeam{}, &VoiceTeamMember{}))
	for _, table := range []any{&VoiceCloneOp{}, &VoiceTeam{}, &VoiceTeamMember{}} {
		require.NoError(t, DB.Where("1 = 1").Delete(table).Error)
	}
}

func TestResolveOfficialCloneForGroup(t *testing.T) {
	useOfficialCloneDB(t)
	now := common.GetTimestamp()
	for _, voice := range []*UserVoice{
		// 重建过一次：站内 ID 不变，上游 ID 换成了 up-private-2。
		{UserId: 7, VoiceId: "site-private", UpstreamVoiceId: "up-private-2", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Visibility: VoiceVisibilityPrivate, VoiceName: "小七", LastUsedAt: now},
		{UserId: 7, VoiceId: "site-stowed", UpstreamVoiceId: "site-stowed", Engine: VoiceEngineOfficial, Status: VoiceStatusStowed, Visibility: VoiceVisibilityPublic, VoiceName: "旧声音"},
		{UserId: 8, VoiceId: "site-public", UpstreamVoiceId: "site-public", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Visibility: VoiceVisibilityPublic, LastUsedAt: now},
	} {
		require.NoError(t, DB.Create(voice).Error)
	}

	t.Run("site id is rewritten to the upstream id in the official group", func(t *testing.T) {
		visible, upstream, err := ResolveUserVoiceForGroup(7, "site-private", false, OfficialCloneGroup)
		require.NoError(t, err)
		assert.Equal(t, "site-private", visible)
		assert.Equal(t, "up-private-2", upstream)
	})

	t.Run("raw upstream id is still subject to the private check", func(t *testing.T) {
		_, _, err := ResolveUserVoiceForGroup(8, "up-private-2", false, OfficialCloneGroup)
		assert.ErrorIs(t, err, ErrUserVoiceForbidden)
		allowed, err := VoiceVisibleTo(8, "up-private-2", false)
		require.NoError(t, err)
		assert.False(t, allowed)
		allowed, err = VoiceVisibleTo(7, "up-private-2", false)
		require.NoError(t, err)
		assert.True(t, allowed)
	})

	t.Run("owner using the raw upstream id resolves to the same clone", func(t *testing.T) {
		visible, upstream, err := ResolveUserVoiceForGroup(7, "up-private-2", false, OfficialCloneGroup)
		require.NoError(t, err)
		assert.Equal(t, "site-private", visible)
		assert.Equal(t, "up-private-2", upstream)
	})

	t.Run("other groups refuse official clones", func(t *testing.T) {
		_, _, err := ResolveUserVoiceForGroup(8, "site-public", false, "生图")
		assert.ErrorIs(t, err, ErrOfficialCloneWrongGroup)
		_, err = ResolveUserVoiceForSpeech(8, "site-public", false)
		assert.ErrorIs(t, err, ErrOfficialCloneWrongGroup)
	})

	t.Run("retired third-party group routes to the official clone", func(t *testing.T) {
		visible, upstream, err := ResolveUserVoiceForGroup(8, "site-public", false, ThirdPartyCloneGroup)
		require.NoError(t, err)
		assert.Equal(t, "site-public", visible)
		assert.Equal(t, "site-public", upstream)
	})

	t.Run("stowed clone tells the owner how to restore it", func(t *testing.T) {
		_, _, err := ResolveUserVoiceForGroup(7, "site-stowed", false, OfficialCloneGroup)
		require.ErrorIs(t, err, ErrOfficialCloneStowed)
		assert.Contains(t, err.Error(), "旧声音")
		assert.Contains(t, err.Error(), "/voice-studio")
	})

	t.Run("stowed public clone tells others to pick another voice", func(t *testing.T) {
		_, _, err := ResolveUserVoiceForGroup(9, "site-stowed", false, OfficialCloneGroup)
		require.ErrorIs(t, err, ErrOfficialCloneStowed)
		assert.Equal(t, "这个公开音色被作者暂时收起了，请换一个音色", err.Error())
	})
}

func TestOfficialCloneMyCloneAlias(t *testing.T) {
	useOfficialCloneDB(t)
	for _, voice := range []*UserVoice{
		{UserId: 5, VoiceId: "minimax-old", Status: "done", CreatedAt: 100},
		{UserId: 5, VoiceId: "minimax-new", Status: "done", CreatedAt: 200},
		{UserId: 5, VoiceId: "official-old", UpstreamVoiceId: "official-old-up", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: 300},
		{UserId: 5, VoiceId: "official-new", UpstreamVoiceId: "official-new-up", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: 400},
		{UserId: 6, VoiceId: "only-stowed", Engine: VoiceEngineOfficial, Status: VoiceStatusStowed, VoiceName: "收起的", CreatedAt: 500},
	} {
		require.NoError(t, DB.Create(voice).Error)
	}

	visible, upstream, err := ResolveUserVoiceForGroup(5, "my-clone", false, OfficialCloneGroup)
	require.NoError(t, err)
	assert.Equal(t, "official-new", visible)
	assert.Equal(t, "official-new-up", upstream)

	// The retired third-party group now resolves through the official route.
	_, upstream, err = ResolveUserVoiceForGroup(5, "my-clone~s~speed_0.8", false, ThirdPartyCloneGroup)
	require.NoError(t, err)
	assert.Equal(t, "official-new-up", upstream)

	_, _, err = ResolveUserVoiceForGroup(6, "my-clone", false, OfficialCloneGroup)
	require.ErrorIs(t, err, ErrOfficialCloneStowed)
	assert.Contains(t, err.Error(), "收起的")
	_, err = ResolveUserVoiceForSpeech(6, "my-clone", false)
	assert.ErrorIs(t, err, ErrNoUsableUserClone, "an official clone is never the alias outside the official group")

	_, _, err = ResolveUserVoiceForGroup(9, "my-clone", false, OfficialCloneGroup)
	assert.ErrorIs(t, err, ErrNoUsableOfficialClone)
}

func TestOfficialCloneUsageTouchIsThrottled(t *testing.T) {
	useOfficialCloneDB(t)
	now := common.GetTimestamp()
	stale := &UserVoice{UserId: 1, VoiceId: "stale", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, LastUsedAt: now - 2*60*60}
	fresh := &UserVoice{UserId: 1, VoiceId: "fresh", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, LastUsedAt: now - 10*60}
	require.NoError(t, DB.Create(stale).Error)
	require.NoError(t, DB.Create(fresh).Error)

	for _, id := range []string{"stale", "fresh"} {
		_, _, err := ResolveUserVoiceForGroup(1, id, false, OfficialCloneGroup)
		require.NoError(t, err)
	}
	stored, err := GetUserVoiceByVoiceId("stale")
	require.NoError(t, err)
	assert.GreaterOrEqual(t, stored.LastUsedAt, now)
	stored, err = GetUserVoiceByVoiceId("fresh")
	require.NoError(t, err)
	assert.Equal(t, now-10*60, stored.LastUsedAt, "used within the hour, so no write")
}

func TestPickStowableOfficialClones(t *testing.T) {
	useOfficialCloneDB(t)
	now := common.GetTimestamp()
	day := int64(24 * 60 * 60)
	for _, voice := range []*UserVoice{
		{UserId: 1, VoiceId: "used-10d", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 40*day, LastUsedAt: now - 10*day},
		{UserId: 2, VoiceId: "never-used-30d", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 30*day},
		{UserId: 3, VoiceId: "used-1d", Engine: VoiceEngineOfficial, Status: VoiceStatusDone, CreatedAt: now - 60*day, LastUsedAt: now - day},
		{UserId: 4, VoiceId: "already-stowed", Engine: VoiceEngineOfficial, Status: VoiceStatusStowed, CreatedAt: now - 90*day},
		{UserId: 5, VoiceId: "minimax", Status: "done", CreatedAt: now - 90*day},
	} {
		require.NoError(t, DB.Create(voice).Error)
	}

	picked, err := PickStowableOfficialClones(now-OfficialCloneIdleForStow, 5)
	require.NoError(t, err)
	ids := make([]string, 0, len(picked))
	for _, voice := range picked {
		ids = append(ids, voice.VoiceId)
	}
	assert.Equal(t, []string{"never-used-30d", "used-10d"}, ids)

	none, err := PickStowableOfficialClones(now-100*day, 5)
	require.NoError(t, err)
	assert.Empty(t, none)
}

func TestUpdateOfficialCloneLabelsChangesOnlyLabels(t *testing.T) {
	useOfficialCloneDB(t)
	record := &UserVoice{
		UserId:      1,
		VoiceId:     "site-labels",
		VoiceName:   "旧名",
		Engine:      VoiceEngineOfficial,
		Status:      VoiceStatusDone,
		LanguageTag: "Chinese",
		Gender:      "Female",
	}
	require.NoError(t, DB.Create(record).Error)

	require.NoError(t, UpdateOfficialCloneLabels(record.Id, "English", "Male", "british"))

	stored, err := GetUserVoiceByVoiceId("site-labels")
	require.NoError(t, err)
	require.NotNil(t, stored)
	assert.Equal(t, "English", stored.LanguageTag)
	assert.Equal(t, "Male", stored.Gender)
	assert.Equal(t, "british", stored.Accent)
	assert.Equal(t, "旧名", stored.VoiceName)
}

func TestMarkOfficialCloneRestoredRequiresStowed(t *testing.T) {
	useOfficialCloneDB(t)
	voice := &UserVoice{UserId: 3, VoiceId: "site", UpstreamVoiceId: "up-1", Engine: VoiceEngineOfficial, Status: VoiceStatusDone}
	require.NoError(t, DB.Create(voice).Error)
	err := MarkOfficialCloneRestored(voice, "up-2", 1000)
	require.Error(t, err)

	require.NoError(t, MarkOfficialCloneStowed(voice.Id, 900))
	require.NoError(t, MarkOfficialCloneRestored(voice, "up-2", 1000))
	stored, err := GetUserVoiceByVoiceId("site")
	require.NoError(t, err)
	assert.Equal(t, VoiceStatusDone, stored.Status)
	assert.Equal(t, "up-2", stored.UpstreamVoiceId)
	assert.Equal(t, int64(1000), stored.LastUsedAt)
	assert.Zero(t, stored.StowedAt)
	ops, err := CountVoiceCloneOpsSince(3, OfficialCloneGroup, 0)
	require.NoError(t, err)
	assert.Equal(t, int64(1), ops)
	assert.True(t, errors.Is(&OfficialCloneStowedError{}, ErrOfficialCloneStowed))
}
