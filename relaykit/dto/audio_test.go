package dto

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestAudioRequestPreservesVoiceSettings(t *testing.T) {
	raw := `{"model":"tts-1","input":"hi","voice":"alloy","voice_settings":{"stability":0.4,"similarity_boost":0.75,"style":0,"use_speaker_boost":true,"speed":1.05}}`

	var request AudioRequest
	require.NoError(t, json.Unmarshal([]byte(raw), &request))
	require.JSONEq(t, `{"stability":0.4,"similarity_boost":0.75,"style":0,"use_speaker_boost":true,"speed":1.05}`, string(request.VoiceSettings))

	encoded, err := json.Marshal(request)
	require.NoError(t, err)

	var roundTrip map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(encoded, &roundTrip))
	require.JSONEq(t, string(request.VoiceSettings), string(roundTrip["voice_settings"]))
}

func TestAudioRequestOmitsEmptyVoiceSettings(t *testing.T) {
	encoded, err := json.Marshal(AudioRequest{Model: "tts-1"})
	require.NoError(t, err)
	require.NotContains(t, string(encoded), "voice_settings")
}
