package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// The speech channels sell the vendor's own ids (eleven_v3) beside the site's
// hyphenated aliases (eleven-v3), and only the hyphenated ones are in the
// catalog table. Both spellings must be reported as audio-only, otherwise the
// underscored ones land in the chat model picker.
func TestIsAudioOnlyModelRecognizesBothSpeechSpellings(t *testing.T) {
	for _, name := range []string{
		"eleven-v3", "eleven-v4-turbo", "eleven_v3", "eleven_v3_conversational",
		"eleven_multilingual_v2", "eleven_flash_v2_5", "eleven_monolingual_v1",
		// The bare vendor name is an alias on the speech channels too.
		"eleven",
		"tts-1", "gpt-4o-mini-tts", "speech-hd", "capcut", "vibi-tts-async",
		"drama-3",
	} {
		t.Run(name, func(t *testing.T) {
			assert.True(t, IsAudioOnlyModel(name, ""))
		})
	}
	for _, name := range []string{
		"gpt-5.6-sol", "gemini-3.8-flash", "grok-4.7", "claude-sonnet-5",
		"gpt-image-2", "deepseek-flash", "",
	} {
		t.Run("chat/"+name, func(t *testing.T) {
			assert.False(t, IsAudioOnlyModel(name, ""))
		})
	}
	// A tag still wins over the name patterns.
	assert.True(t, IsAudioOnlyModel("custom-voice-engine", "语音"))
}
