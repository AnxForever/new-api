package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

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
