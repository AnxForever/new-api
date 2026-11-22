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

// The adapter still advertises every clone on the shared upstream account,
// including the MiniMax-era rows the site no longer sells and clones with no
// ownership record at all. Both would be a picker of guaranteed failures.
func TestFilterVisibleVoicesDropsRetiredAndUnownedClones(t *testing.T) {
	db := setupVoiceCatalogDB(t)
	for _, voice := range []model.UserVoice{
		{UserId: 7, VoiceId: "retired", Status: "done", Visibility: model.VoiceVisibilityPublic, Engine: model.VoiceEngineRetired},
		{UserId: 7, VoiceId: "standard", Status: "done", Visibility: model.VoiceVisibilityPublic, Engine: model.VoiceEngineStandard},
	} {
		require.NoError(t, db.Create(&voice).Error)
	}

	catalog := voiceCatalogPayload{Voices: []voiceCatalogItem{
		{VoiceId: "preset-1", Source: "preset"},
		{VoiceId: "retired", Source: "cloned"},
		{VoiceId: "standard", Source: "cloned"},
		{VoiceId: "orphan", Source: "cloned"},
	}}
	filtered := filterVisibleVoices(catalog, 7, false)

	ids := make([]string, 0, len(filtered.Voices))
	for _, item := range filtered.Voices {
		ids = append(ids, item.VoiceId)
	}
	assert.Equal(t, []string{"preset-1", "standard"}, ids)

	admin := filterVisibleVoices(catalog, 9, true)
	assert.Equal(t, []string{"preset-1", "standard"}, idsOf(admin), "an admin does not get the dead rows back either")
}

func idsOf(catalog voiceCatalogPayload) []string {
	ids := make([]string, 0, len(catalog.Voices))
	for _, item := range catalog.Voices {
		ids = append(ids, item.VoiceId)
	}
	return ids
}

func TestFilterCatalogForGroupKeepsOnlySpeakableVoices(t *testing.T) {
	catalog := voiceCatalogPayload{Voices: []voiceCatalogItem{
		{VoiceId: "nina", Name: "Nina · 甜系少女", Source: "preset", Official: false},
		{VoiceId: "sarah", Name: "Sarah · 女声", Source: "preset", Official: true},
		{VoiceId: "studio-clone", Source: "cloned", Official: false},
	}}

	official := filterCatalogForGroup(catalog, model.OfficialCloneGroup)
	require.Len(t, official.Voices, 1, "the official group must not advertise third-party presets")
	assert.Equal(t, "sarah", official.Voices[0].VoiceId)

	thirdParty := filterCatalogForGroup(catalog, model.ThirdPartyCloneGroup)
	assert.Len(t, thirdParty.Voices, 3, "the third-party route speaks the whole library")

	// A membership/other group is served by the official channel, so it gets
	// the same list as the official group.
	other := filterCatalogForGroup(catalog, "会员")
	require.Len(t, other.Voices, 1)
	assert.Equal(t, "sarah", other.Voices[0].VoiceId)

	// No group on the context means no filtering: the channel key path used by
	// the studio and internal callers keeps the full catalog.
	unfiltered := filterCatalogForGroup(catalog, "")
	assert.Len(t, unfiltered.Voices, 3)
}

func TestNormalizeCatalogItemsMarksMissingIDs(t *testing.T) {
	catalog := normalizeCatalogItems(voiceCatalogPayload{})
	require.NotNil(t, catalog.Voices)
	assert.Empty(t, catalog.Voices)

	catalog = normalizeCatalogItems(voiceCatalogPayload{Voices: []voiceCatalogItem{{VoiceId: "sarah"}}})
	require.Len(t, catalog.Voices, 1)
	assert.Equal(t, "sarah", catalog.Voices[0].Id)
}
