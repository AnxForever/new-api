package controller

import (
	"encoding/json"
	"testing"

	"github.com/QuantumNous/new-api/common"
)

// The voice adapter marks allowlisted ElevenLabs premade voices with
// official/provider/description/preview_url. The catalog DTO must keep those
// fields, otherwise the studio cannot badge official voices or filter them.
func TestVoiceCatalogKeepsOfficialMetadata(t *testing.T) {
	payload := []byte(`{
		"voices": [{
			"voice_id": "officialvoice0001",
			"name": "Sarah",
			"description": "Mature, Reassuring",
			"preview_url": "https://example.invalid/preview.mp3",
			"labels": {"language": "en"},
			"aliases": [],
			"source": "preset",
			"status": "ready",
			"provider": "elevenlabs",
			"official": true
		}],
		"default_voice_id": ""
	}`)
	var catalog voiceCatalogPayload
	if err := common.Unmarshal(payload, &catalog); err != nil {
		t.Fatalf("unmarshal catalog: %v", err)
	}
	if len(catalog.Voices) != 1 {
		t.Fatalf("voices = %d, want 1", len(catalog.Voices))
	}
	item := catalog.Voices[0]
	if !item.Official || item.Provider != "elevenlabs" {
		t.Fatalf("official metadata dropped: %+v", item)
	}
	if item.Description != "Mature, Reassuring" || item.PreviewUrl != "https://example.invalid/preview.mp3" {
		t.Fatalf("catalog metadata dropped: %+v", item)
	}

	encoded, err := json.Marshal(item)
	if err != nil {
		t.Fatalf("marshal item: %v", err)
	}
	var raw map[string]any
	if err := json.Unmarshal(encoded, &raw); err != nil {
		t.Fatalf("round-trip: %v", err)
	}
	if raw["official"] != true || raw["provider"] != "elevenlabs" {
		t.Fatalf("response lost official fields: %v", raw)
	}
}

func TestVoiceCatalogKeepsFishCapabilities(t *testing.T) {
	payload := []byte(`{
		"voices": [{"voice_id":"fishvoice0001","name":"Fish voice","official":true,"provider":"fish"}],
		"default_voice_id": "fishvoice0001",
		"official_provider": "fish",
		"official_capabilities": {"streaming":true,"timestamps":true,"audio_effects":false}
	}`)
	var catalog voiceCatalogPayload
	if err := common.Unmarshal(payload, &catalog); err != nil {
		t.Fatalf("unmarshal catalog: %v", err)
	}
	if catalog.OfficialProvider != "fish" {
		t.Fatalf("official provider = %q", catalog.OfficialProvider)
	}
	if !catalog.OfficialCapabilities["streaming"] || !catalog.OfficialCapabilities["timestamps"] {
		t.Fatalf("streaming/timestamps capabilities dropped: %+v", catalog.OfficialCapabilities)
	}
	if catalog.OfficialCapabilities["audio_effects"] {
		t.Fatalf("unsupported audio effects capability enabled: %+v", catalog.OfficialCapabilities)
	}
}

// A regular (non-official) voice must not gain empty official fields in the
// response, so the payload stays identical to before the change.
func TestVoiceCatalogOmitsOfficialFieldsForRegularVoices(t *testing.T) {
	payload := []byte(`{"voices":[{"voice_id":"zhvoice0001","name":"珊珊","source":"preset"}]}`)
	var catalog voiceCatalogPayload
	if err := common.Unmarshal(payload, &catalog); err != nil {
		t.Fatalf("unmarshal catalog: %v", err)
	}
	encoded, err := json.Marshal(catalog.Voices[0])
	if err != nil {
		t.Fatalf("marshal item: %v", err)
	}
	var raw map[string]any
	if err := json.Unmarshal(encoded, &raw); err != nil {
		t.Fatalf("round-trip: %v", err)
	}
	for _, key := range []string{"official", "provider", "description", "preview_url"} {
		if _, ok := raw[key]; ok {
			t.Fatalf("regular voice unexpectedly exposes %q: %v", key, raw)
		}
	}
}
