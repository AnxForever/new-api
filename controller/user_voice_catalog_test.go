package controller

import (
	"fmt"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/model"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupVoiceCatalogDB(t *testing.T) *gorm.DB {
	t.Helper()
	previous := model.DB
	dsn := fmt.Sprintf("file:%s?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	require.NoError(t, err)
	model.DB = db
	t.Cleanup(func() {
		model.DB = previous
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	require.NoError(t, db.AutoMigrate(&model.UserVoice{}))
	return db
}

func TestFilterVisibleVoicesHidesOtherUsersPrivateClones(t *testing.T) {
	db := setupVoiceCatalogDB(t)
	for _, voice := range []model.UserVoice{
		{UserId: 7, VoiceId: "mine", Status: "done", Visibility: model.VoiceVisibilityPrivate},
		{UserId: 8, VoiceId: "theirs", Status: "done", Visibility: model.VoiceVisibilityPrivate},
		{UserId: 8, VoiceId: "shared", Status: "done", Visibility: model.VoiceVisibilityPublic},
	} {
		require.NoError(t, db.Create(&voice).Error)
	}

	catalog := voiceCatalogPayload{Voices: []voiceCatalogItem{
		{VoiceId: "public-1", Source: "system"},
		{VoiceId: "mine", Source: "cloned"},
		{VoiceId: "theirs", Source: "cloned"},
		{VoiceId: "shared", Source: "cloned"},
	}}
	filtered := filterVisibleVoices(catalog, 7, false)

	ids := make([]string, 0, len(filtered.Voices))
	for _, item := range filtered.Voices {
		ids = append(ids, item.VoiceId)
	}
	assert.Equal(t, []string{"public-1", "mine", "shared"}, ids)
	assert.True(t, filtered.Voices[1].OwnedByMe)
	assert.Equal(t, model.VoiceVisibilityPublic, filtered.Voices[2].Visibility)

	admin := filterVisibleVoices(catalog, 9, true)
	assert.Len(t, admin.Voices, 4, "an admin sees every clone")
}
