package service

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testVoiceGenerationID = "12345678-1234-1234-1234-123456789abc"

func TestVoiceAudioStorageRoundTrip(t *testing.T) {
	t.Setenv("VOICE_HISTORY_DIR", t.TempDir())
	audio := []byte("ID3 fake mp3 payload")

	require.NoError(t, SaveVoiceAudio(5, testVoiceGenerationID, audio))
	stored, err := ReadVoiceAudio(5, testVoiceGenerationID)
	require.NoError(t, err)
	assert.Equal(t, audio, stored)

	require.NoError(t, DeleteVoiceAudio(5, testVoiceGenerationID))
	_, err = ReadVoiceAudio(5, testVoiceGenerationID)
	assert.ErrorIs(t, err, ErrVoiceAudioNotFound)
}

func TestVoiceAudioRejectsUnsafeIdentifiers(t *testing.T) {
	t.Setenv("VOICE_HISTORY_DIR", t.TempDir())
	assert.Error(t, SaveVoiceAudio(5, "../../etc/passwd", []byte("x")))
	assert.Error(t, SaveVoiceAudio(0, testVoiceGenerationID, []byte("x")))
	_, err := ReadVoiceAudio(5, "not-a-uuid")
	assert.ErrorIs(t, err, ErrVoiceAudioNotFound)
}

func TestVoiceAudioRejectsEmptyPayload(t *testing.T) {
	t.Setenv("VOICE_HISTORY_DIR", t.TempDir())
	err := SaveVoiceAudio(5, testVoiceGenerationID, nil)
	assert.Error(t, err)
	assert.False(t, errors.Is(err, ErrVoiceAudioTooLarge))
}
