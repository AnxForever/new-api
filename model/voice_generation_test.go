package model

import (
	"fmt"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestVoiceGenerationCRUDIsScopedToOwner(t *testing.T) {
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&VoiceGeneration{}))

	record := &VoiceGeneration{
		Id:           "11111111-1111-1111-1111-111111111111",
		UserId:       7,
		Text:         "hello",
		Model:        "eleven-v4",
		VoiceId:      "voice-1",
		VoiceName:    "Rachel",
		SegmentIndex: 1,
		SegmentTotal: 2,
		MimeType:     "audio/mpeg",
		SizeBytes:    12,
		CreatedAt:    100,
	}
	require.NoError(t, CreateVoiceGeneration(record))

	list, err := ListVoiceGenerations(7, 10)
	require.NoError(t, err)
	require.Len(t, list, 1)
	assert.Equal(t, record.Id, list[0].Id)

	// Another user cannot read, share or delete it.
	other, err := GetVoiceGeneration(8, record.Id)
	require.NoError(t, err)
	assert.Nil(t, other)
	updated, err := UpdateVoiceGenerationShareToken(8, record.Id, "token")
	require.NoError(t, err)
	assert.False(t, updated)
	deleted, err := DeleteVoiceGeneration(8, record.Id)
	require.NoError(t, err)
	assert.False(t, deleted)

	owned, err := GetVoiceGeneration(7, record.Id)
	require.NoError(t, err)
	require.NotNil(t, owned)

	updated, err = UpdateVoiceGenerationShareToken(7, record.Id, "abc")
	require.NoError(t, err)
	require.True(t, updated)
	shared, err := GetVoiceGenerationByShareToken("abc")
	require.NoError(t, err)
	require.NotNil(t, shared)
	assert.Equal(t, record.Id, shared.Id)

	deleted, err = DeleteVoiceGeneration(7, record.Id)
	require.NoError(t, err)
	assert.True(t, deleted)
}

func TestPruneVoiceGenerationsKeepsNewestRows(t *testing.T) {
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&VoiceGeneration{}))
	require.NoError(t, db.Where("1 = 1").Delete(&VoiceGeneration{}).Error)

	for index := 0; index < 5; index++ {
		require.NoError(t, CreateVoiceGeneration(&VoiceGeneration{
			Id:        fmt.Sprintf("00000000-0000-0000-0000-%012d", index+1),
			UserId:    9,
			Text:      "line",
			Model:     "eleven-v4",
			VoiceId:   "v",
			CreatedAt: int64(index + 1),
		}))
	}

	stale, err := PruneVoiceGenerations(9, 2)
	require.NoError(t, err)
	require.Len(t, stale, 3)
	// The prune helper returns rows for file cleanup; the two newest rows must
	// stay regardless of the order it reports them in.
	remaining, err := ListVoiceGenerations(9, 10)
	require.NoError(t, err)
	require.Len(t, remaining, 2)
	assert.Equal(t, int64(5), remaining[0].CreatedAt)
	assert.Equal(t, int64(4), remaining[1].CreatedAt)
}
