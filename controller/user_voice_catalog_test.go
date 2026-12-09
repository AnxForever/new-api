package controller

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// setupIsolatedVoiceDatabase points the process-wide database globals at a
// fresh SQLite file for one test. model.InitDB runs because the shared SQL
// helpers (the dialect-quoted "group" column and friends) are only initialized
// there; a raw connection leaves them empty and every query built with them is
// invalid. Every global it changes is restored when the test ends.
func setupIsolatedVoiceDatabase(t *testing.T) *gorm.DB {
	t.Helper()

	previousDB, previousLogDB := model.DB, model.LOG_DB
	previousType, previousLogType := common.MainDatabaseType(), common.LogDatabaseType()
	previousMaster, previousCache, previousRedis, previousSQLite := common.IsMasterNode, common.MemoryCacheEnabled, common.RedisEnabled, common.SQLitePath
	var db *gorm.DB
	// Resolve the directory first so this cleanup runs after the pool closes;
	// t.Cleanup is LIFO and TempDir's own removal would otherwise come first.
	dir := t.TempDir()
	t.Cleanup(func() {
		if db != nil {
			if sqlDB, err := db.DB(); err == nil {
				_ = sqlDB.Close()
			}
		}
		model.DB, model.LOG_DB = previousDB, previousLogDB
		common.SetDatabaseTypes(previousType, previousLogType)
		common.IsMasterNode, common.MemoryCacheEnabled, common.RedisEnabled, common.SQLitePath = previousMaster, previousCache, previousRedis, previousSQLite
	})

	t.Setenv("SQL_DSN", "")
	t.Setenv("LOG_SQL_DSN", "")
	common.IsMasterNode, common.MemoryCacheEnabled, common.RedisEnabled = false, false, false
	common.SQLitePath = filepath.Join(dir, "voice.db")
	require.NoError(t, model.InitDB())
	db = model.DB
	model.LOG_DB = db
	return db
}

func setupVoiceCatalogDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := setupIsolatedVoiceDatabase(t)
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
	}, DefaultVoiceId: "nina"}

	official := filterCatalogForGroup(catalog, model.OfficialCloneGroup)
	require.Len(t, official.Voices, 1, "the official group must not advertise third-party presets")
	assert.Equal(t, "sarah", official.Voices[0].VoiceId)
	assert.Empty(t, official.DefaultVoiceId, "a filtered-out default must not point at an unusable voice")

	thirdParty := filterCatalogForGroup(catalog, model.ThirdPartyCloneGroup)
	assert.Len(t, thirdParty.Voices, 1, "the retired third-party group now uses the official route")
	assert.Empty(t, thirdParty.DefaultVoiceId)
	assert.Equal(t, "sarah", thirdParty.Voices[0].VoiceId)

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

func TestFilterLibraryForGroupKeepsOnlySpeakableOfficialVoices(t *testing.T) {
	library := map[string]any{
		"voices": []any{
			map[string]any{
				"voice_id": "D0xduROytBDuuCSH3aQy",
				"name":     "Lambda - Narrator",
				"official": false,
			},
			map[string]any{
				"voice_id":   "official-shared",
				"name":       "Official shared",
				"official":   true,
				"commercial": "paid",
			},
		},
		"page": 0,
	}

	official := filterLibraryForGroup(library, model.OfficialCloneGroup)
	voices, ok := official["voices"].([]any)
	require.True(t, ok)
	require.Len(t, voices, 1)
	item, ok := voices[0].(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "official-shared", item["voice_id"])
	assert.Equal(t, "paid", item["commercial"], "filtering must preserve library metadata")
	assert.Equal(t, 0, official["page"])

	thirdParty := filterLibraryForGroup(library, model.ThirdPartyCloneGroup)
	assert.Len(t, thirdParty["voices"], 1, "the retired third-party group keeps the official library")
}

func TestNormalizeCatalogItemsMarksMissingIDs(t *testing.T) {
	catalog := normalizeCatalogItems(voiceCatalogPayload{})
	require.NotNil(t, catalog.Voices)
	assert.Empty(t, catalog.Voices)

	catalog = normalizeCatalogItems(voiceCatalogPayload{Voices: []voiceCatalogItem{{VoiceId: "sarah"}}})
	require.Len(t, catalog.Voices, 1)
	assert.Equal(t, "sarah", catalog.Voices[0].Id)
}

func TestNormalizeCatalogItemsMarksVoicesNeedingVerification(t *testing.T) {
	catalog := normalizeCatalogItems(voiceCatalogPayload{
		Voices: []voiceCatalogItem{
			{VoiceId: "flagged"},
			{VoiceId: "healthy"},
		},
		VerificationRequired: map[string]float64{"flagged": 1},
	})
	require.Len(t, catalog.Voices, 2)
	assert.True(t, catalog.Voices[0].VerificationRequired)
	assert.False(t, catalog.Voices[1].VerificationRequired)
}

// The adapter stamps each refusal with time.time(), so the flag map carries
// fractional epoch seconds. Decoding it as an integer map failed the whole
// payload, which surfaced as an empty voice list for every user.
func TestCatalogPayloadDecodesFractionalVerificationStamps(t *testing.T) {
	body := `{"voices":[{"voice_id":"flagged"},{"voice_id":"healthy"}],` +
		`"verification_required":{"flagged":1796009383.0044603}}`
	var catalog voiceCatalogPayload
	require.NoError(t, json.Unmarshal([]byte(body), &catalog))

	catalog = normalizeCatalogItems(catalog)
	require.Len(t, catalog.Voices, 2)
	assert.True(t, catalog.Voices[0].VerificationRequired)
	assert.False(t, catalog.Voices[1].VerificationRequired)
}
