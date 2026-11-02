package controller

import (
	"errors"

	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/types"
)

// validateSpeechModelEndpoint rejects known TTS models on chat protocols before
// token estimation, quota reservation, provider calls or retry selection.
func validateSpeechModelEndpoint(name string, format types.RelayFormat) error {
	switch format {
	case types.RelayFormatOpenAI, types.RelayFormatClaude, types.RelayFormatGemini,
		types.RelayFormatOpenAIResponses, types.RelayFormatOpenAIResponsesCompaction:
		if model.IsAudioOnlyModel(name, "") {
			return errors.New("this is a speech synthesis model; use POST /v1/audio/speech with input and voice instead of a chat endpoint")
		}
	}
	return nil
}
