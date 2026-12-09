package model

import (
	"errors"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestResolveUserVoiceForSpeech(t *testing.T) {
	useUserVoiceDB(t)
	for _, voice := range []*UserVoice{
		{UserId: 7, VoiceId: "private-done", Status: "done", Visibility: VoiceVisibilityPrivate, CreatedAt: 100},
		{UserId: 7, VoiceId: "private-processing", Status: "processing", Visibility: VoiceVisibilityPrivate, CreatedAt: 200},
		{UserId: 8, VoiceId: "public-done", Status: "done", Visibility: VoiceVisibilityPublic},
	} {
		require.NoError(t, DB.Create(voice).Error)
	}
	for _, tc := range []struct {
		name  string
		user  int
		voice string
		admin bool
		want  string
		err   error
	}{
		{name: "own alias selects completed clone", user: 7, voice: "my-clone", want: "private-done"},
		{name: "own encoded alias still authorizes bare clone", user: 7, voice: "my-clone~s~legacy-tuning", want: "private-done"},
		{name: "foreign private clone is denied", user: 8, voice: "private-done", err: ErrUserVoiceForbidden},
		{name: "tuning cannot hide foreign clone identity", user: 8, voice: "private-done~s~legacy-tuning", err: ErrUserVoiceForbidden},
		{name: "known processing clone is not usable", user: 7, voice: "private-processing", err: ErrUserVoiceNotReady},
		{name: "no own clone does not use another user", user: 9, voice: "my-clone", err: ErrNoUsableUserClone},
		{name: "public clone remains available", user: 9, voice: "public-done", want: "public-done"},
		{name: "public preset remains available", user: 9, voice: "alloy", want: "alloy"},
		{name: "administrator retains explicit access", user: 9, voice: "private-done", admin: true, want: "private-done"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			voice, err := ResolveUserVoiceForSpeech(tc.user, tc.voice, tc.admin)
			if tc.err != nil {
				assert.True(t, errors.Is(err, tc.err))
				assert.Empty(t, voice)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, voice)
		})
	}
}

func useUserVoiceDB(t *testing.T) {
	t.Helper()
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&UserVoice{}))
	require.NoError(t, db.Where("1 = 1").Delete(&UserVoice{}).Error)
}

func TestNormalizeVoiceVisibility(t *testing.T) {
	assert.Equal(t, VoiceVisibilityPrivate, NormalizeVoiceVisibility("private"))
	assert.Equal(t, VoiceVisibilityPrivate, NormalizeVoiceVisibility("  PRIVATE "))
	assert.Equal(t, VoiceVisibilityPublic, NormalizeVoiceVisibility("public"))
	assert.Equal(t, VoiceVisibilityPublic, NormalizeVoiceVisibility(""))
	assert.Equal(t, VoiceVisibilityPublic, NormalizeVoiceVisibility("shared"))
}

func TestNormalizeNewVoiceVisibility(t *testing.T) {
	assert.Equal(t, VoiceVisibilityPublic, NormalizeNewVoiceVisibility("public"))
	assert.Equal(t, VoiceVisibilityPublic, NormalizeNewVoiceVisibility(" PUBLIC "))
	assert.Equal(t, VoiceVisibilityPrivate, NormalizeNewVoiceVisibility("private"))
	// 省略或拼错的可见性按私有处理：新音色默认不给全站用。
	assert.Equal(t, VoiceVisibilityPrivate, NormalizeNewVoiceVisibility(""))
	assert.Equal(t, VoiceVisibilityPrivate, NormalizeNewVoiceVisibility("shared"))
}

func TestVoiceVisibleTo(t *testing.T) {
	useUserVoiceDB(t)

	public := &UserVoice{UserId: 7, VoiceId: "public-voice", Visibility: VoiceVisibilityPublic}
	private := &UserVoice{UserId: 7, VoiceId: "private-voice", Visibility: VoiceVisibilityPrivate}
	legacy := &UserVoice{UserId: 8, VoiceId: "legacy-voice"} // 迁移前的行没有可见性，按公开处理
	require.NoError(t, DB.Create(public).Error)
	require.NoError(t, DB.Create(private).Error)
	require.NoError(t, DB.Create(legacy).Error)

	// 公开音色：任何登录用户都能用。
	allowed, err := VoiceVisibleTo(9, "public-voice", false)
	require.NoError(t, err)
	assert.True(t, allowed)

	// 私有音色：只有创建者能用。
	allowed, err = VoiceVisibleTo(9, "private-voice", false)
	require.NoError(t, err)
	assert.False(t, allowed)

	allowed, err = VoiceVisibleTo(7, "private-voice", false)
	require.NoError(t, err)
	assert.True(t, allowed)

	// 管理员保留可见性，便于管理。
	allowed, err = VoiceVisibleTo(9, "private-voice", true)
	require.NoError(t, err)
	assert.True(t, allowed)

	// 没有归属记录的音色（预设、站点外克隆）沿用旧行为。
	allowed, err = VoiceVisibleTo(9, "preset-voice", false)
	require.NoError(t, err)
	assert.True(t, allowed)

	allowed, err = VoiceVisibleTo(9, "legacy-voice", false)
	require.NoError(t, err)
	assert.True(t, allowed)
}

func TestUpdateUserVoiceVisibility(t *testing.T) {
	useUserVoiceDB(t)

	voice := &UserVoice{UserId: 3, VoiceId: "voice-1", Visibility: VoiceVisibilityPublic}
	require.NoError(t, DB.Create(voice).Error)

	require.NoError(t, UpdateUserVoiceVisibility("voice-1", "private"))
	stored, err := GetUserVoiceByVoiceId("voice-1")
	require.NoError(t, err)
	require.NotNil(t, stored)
	assert.Equal(t, VoiceVisibilityPrivate, stored.Visibility)

	require.NoError(t, UpdateUserVoiceVisibility("voice-1", "anything"))
	stored, err = GetUserVoiceByVoiceId("voice-1")
	require.NoError(t, err)
	require.NotNil(t, stored)
	assert.Equal(t, VoiceVisibilityPublic, stored.Visibility)
}

func TestGetPreferredUserVoice(t *testing.T) {
	useUserVoiceDB(t)

	// 没有克隆音色时返回 nil，调用方据此给出明确提示。
	missing, err := GetPreferredUserVoice(5)
	require.NoError(t, err)
	assert.Nil(t, missing)

	older := &UserVoice{UserId: 5, VoiceId: "older", Status: "done", CreatedAt: 100}
	newer := &UserVoice{UserId: 5, VoiceId: "newer", Status: "done", CreatedAt: 200}
	processing := &UserVoice{UserId: 5, VoiceId: "processing", Status: "processing", CreatedAt: 300}
	otherUser := &UserVoice{UserId: 6, VoiceId: "other", Status: "done", CreatedAt: 400}
	require.NoError(t, DB.Create(older).Error)
	require.NoError(t, DB.Create(newer).Error)
	require.NoError(t, DB.Create(processing).Error)
	require.NoError(t, DB.Create(otherUser).Error)

	// 取本人最新的已完成音色；处理中和他人的音色都不参与。
	preferred, err := GetPreferredUserVoice(5)
	require.NoError(t, err)
	require.NotNil(t, preferred)
	assert.Equal(t, "newer", preferred.VoiceId)
}

func TestListUsableVoiceNamesFiltersByGroup(t *testing.T) {
	useUserVoiceDB(t)
	for _, voice := range []*UserVoice{
		{UserId: 7, VoiceId: "official", VoiceName: "官方音色", Status: VoiceStatusDone, Engine: VoiceEngineOfficial, LastUsedAt: 100},
		{UserId: 7, VoiceId: "standard", VoiceName: "标准音色", Status: VoiceStatusDone, Engine: VoiceEngineStandard, LastUsedAt: 200},
		{UserId: 7, VoiceId: "promoted", VoiceName: "已搬运", Status: VoiceStatusDone, Engine: VoiceEngineOfficial, PromotedFrom: "standard", LastUsedAt: 300},
		{UserId: 7, VoiceId: "stowed", VoiceName: "已收起", Status: VoiceStatusStowed, Engine: VoiceEngineOfficial, LastUsedAt: 400},
		{UserId: 7, VoiceId: "retired", VoiceName: "已退役", Status: VoiceStatusDone, Engine: VoiceEngineRetired, LastUsedAt: 500},
		{UserId: 8, VoiceId: "other", VoiceName: "别人的", Status: VoiceStatusDone, Engine: VoiceEngineOfficial, LastUsedAt: 600},
	} {
		require.NoError(t, DB.Create(voice).Error)
	}

	official, err := ListUsableVoiceNames(7, OfficialCloneGroup, 3)
	require.NoError(t, err)
	assert.Equal(t, []string{"已搬运", "官方音色"}, official)

	thirdParty, err := ListUsableVoiceNames(7, ThirdPartyCloneGroup, 3)
	require.NoError(t, err)
	assert.Equal(t, []string{"已搬运", "官方音色"}, thirdParty)
}

func TestVoiceTuningDefaultStoresOnlyApprovedSettings(t *testing.T) {
	useUserVoiceDB(t)
	common.OptionMapRWMutex.Lock()
	if common.OptionMap == nil {
		common.OptionMap = map[string]string{}
	}
	common.OptionMapRWMutex.Unlock()
	t.Cleanup(func() {
		common.OptionMapRWMutex.Lock()
		delete(common.OptionMap, voiceTuningOptionPrefix+"voice-tuned")
		common.OptionMapRWMutex.Unlock()
	})

	require.NoError(t, SetVoiceTuningDefault("voice-tuned", map[string]any{
		"stability": 0.2, "similarity_boost": 0.9,
	}))

	stored := GetVoiceTuningDefault("voice-tuned")
	require.NotNil(t, stored)
	assert.InDelta(t, 0.2, stored["stability"], 1e-9)
	assert.InDelta(t, 0.9, stored["similarity_boost"], 1e-9)

	assert.Error(t, SetVoiceTuningDefault("voice-tuned", map[string]any{"style": 0.5}))
	assert.Error(t, SetVoiceTuningDefault("voice-tuned", map[string]any{"stability": 1.5}))
	assert.Nil(t, GetVoiceTuningDefault("voice-untuned"))
}

func TestFindVoiceIdNearMissSuggestsTheFullId(t *testing.T) {
	useUserVoiceDB(t)
	require.NoError(t, DB.Create(&UserVoice{
		UserId: 1, VoiceId: "XnDe1QuQLXqPVpkCCA3O", VoiceName: "猫猫鱼",
		Engine: VoiceEngineOfficial, Status: VoiceStatusDone, Visibility: VoiceVisibilityPublic,
	}).Error)

	got, ok := FindVoiceIdNearMiss("XnDe1QLXqPVpkCCA3O")
	require.True(t, ok)
	assert.Equal(t, "XnDe1QuQLXqPVpkCCA3O", got)

	_, ok = FindVoiceIdNearMiss("abcdefghijklmnopqrst")
	assert.False(t, ok)
	_, ok = FindVoiceIdNearMiss("short")
	assert.False(t, ok)
}
