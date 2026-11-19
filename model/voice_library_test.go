package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func useVoiceLibraryDB(t *testing.T) {
	t.Helper()
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&VoiceLibraryItem{}))
	require.NoError(t, db.Where("1 = 1").Delete(&VoiceLibraryItem{}).Error)
	InvalidateVoiceLibraryCache()
	t.Cleanup(InvalidateVoiceLibraryCache)
}

func TestSaveVoiceLibraryItemRevivesARemovedVoice(t *testing.T) {
	useVoiceLibraryDB(t)
	first := &VoiceLibraryItem{
		SharedVoiceId: "shared-1",
		VoiceId:       "voice-1",
		PublicOwnerId: "owner-1",
		Name:          "Viraj",
		Status:        VoiceLibraryActive,
	}
	require.NoError(t, SaveVoiceLibraryItem(first))
	require.NotZero(t, first.Id)
	require.NoError(t, MarkVoiceLibraryItemRemoved(first.Id, 100))

	again := &VoiceLibraryItem{
		SharedVoiceId: "shared-1",
		VoiceId:       "voice-1",
		PublicOwnerId: "owner-1",
		Name:          "Viraj renamed",
		Language:      "hi",
		Status:        VoiceLibraryActive,
	}
	require.NoError(t, SaveVoiceLibraryItem(again), "the unique index must not block a re-add")
	assert.Equal(t, first.Id, again.Id)

	items, err := ListVoiceLibraryItems()
	require.NoError(t, err)
	require.Len(t, items, 1, "a re-added voice reuses its row")
	assert.Equal(t, VoiceLibraryActive, items[0].Status)
	assert.Equal(t, "Viraj renamed", items[0].Name)
	assert.EqualValues(t, 0, items[0].RemovedAt)
}

func TestTouchVoiceLibraryUsageOnlyTouchesPoolVoices(t *testing.T) {
	useVoiceLibraryDB(t)
	require.NoError(t, CreateVoiceLibraryFixture("shared-1", "voice-1"))
	InvalidateVoiceLibraryCache()

	TouchVoiceLibraryUsage("voice-1", 10_000)
	var stored VoiceLibraryItem
	require.NoError(t, DB.Where("shared_voice_id = ?", "shared-1").First(&stored).Error)
	assert.EqualValues(t, 10_000, stored.LastUsedAt)

	// Inside the throttle window the row is left alone.
	TouchVoiceLibraryUsage("voice-1", 10_060)
	stored = VoiceLibraryItem{}
	require.NoError(t, DB.Where("shared_voice_id = ?", "shared-1").First(&stored).Error)
	assert.EqualValues(t, 10_000, stored.LastUsedAt)

	// A voice that is not in the pool never writes.
	TouchVoiceLibraryUsage("some-clone", 20_000)
	stored = VoiceLibraryItem{}
	require.NoError(t, DB.Where("shared_voice_id = ?", "shared-1").First(&stored).Error)
	assert.EqualValues(t, 10_000, stored.LastUsedAt)
}

func CreateVoiceLibraryFixture(sharedVoiceId, voiceId string) error {
	return SaveVoiceLibraryItem(&VoiceLibraryItem{
		SharedVoiceId: sharedVoiceId,
		VoiceId:       voiceId,
		PublicOwnerId: "owner-1",
		Name:          "fixture",
		Status:        VoiceLibraryActive,
	})
}

func TestEvictableVoiceLibraryItemRespectsIdleAndStatus(t *testing.T) {
	useVoiceLibraryDB(t)
	now := int64(10 * VoiceLibraryIdleForEvict)
	fresh := &VoiceLibraryItem{SharedVoiceId: "shared-fresh", VoiceId: "voice-fresh", PublicOwnerId: "o", Name: "fresh", Status: VoiceLibraryActive, CreatedAt: now, LastUsedAt: now}
	stale := &VoiceLibraryItem{SharedVoiceId: "shared-stale", VoiceId: "voice-stale", PublicOwnerId: "o", Name: "stale", Status: VoiceLibraryActive, CreatedAt: now - 2*VoiceLibraryIdleForEvict, LastUsedAt: now - 2*VoiceLibraryIdleForEvict}
	removed := &VoiceLibraryItem{SharedVoiceId: "shared-removed", VoiceId: "voice-removed", PublicOwnerId: "o", Name: "removed", Status: VoiceLibraryRemoved, CreatedAt: now - 5*VoiceLibraryIdleForEvict}
	for _, item := range []*VoiceLibraryItem{fresh, stale, removed} {
		require.NoError(t, DB.Create(item).Error)
	}

	candidate, err := EvictableVoiceLibraryItem(now)
	require.NoError(t, err)
	require.NotNil(t, candidate)
	assert.Equal(t, "shared-stale", candidate.SharedVoiceId, "the longest idle active voice goes first")

	require.NoError(t, MarkVoiceLibraryItemRemoved(stale.Id, now))
	candidate, err = EvictableVoiceLibraryItem(now)
	require.NoError(t, err)
	assert.Nil(t, candidate, "a fresh voice is never evicted")
}
