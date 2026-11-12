package assistant_setting_test

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func metadataEntry() assistant_setting.KnowledgeEntry {
	entry := assistant_setting.KnowledgeEntry{
		ID: "voice-setup", Title: "音色配置 <指南>", Content: "先确认客户端协议。\nKeep < > & 🎨", SourceURL: "/voices", Revision: 3,
		ReviewedAt: "2026-11-11T00:00:00.000Z", Keywords: []string{"音色", "voice setup"}, Kind: "procedure",
		Scope:    &assistant_setting.KnowledgeScope{Surfaces: []string{"site", "third_party"}, Tasks: []string{"voice_clone", "voice_client"}, Protocols: []string{"openai_tts"}, VoiceOrigins: []string{"own_clone"}},
		Requires: []string{"client_protocol", "voice_origin"},
	}
	entry.ReviewedHash = assistant_setting.KnowledgeReviewHash(entry)
	return entry
}

func entryJSON(t *testing.T, entry assistant_setting.KnowledgeEntry) string {
	t.Helper()
	encoded, err := common.Marshal([]assistant_setting.KnowledgeEntry{entry})
	require.NoError(t, err)
	return string(encoded)
}

func TestKnowledgeReviewHashV1CompatibilityAndV2Vector(t *testing.T) {
	legacy := assistant_setting.KnowledgeEntry{ID: "help-studio", Title: "生图工作台 <指南>", Content: "第一行\nSecond line < > & 🎨", SourceURL: "/studio/", Revision: 2, ReviewedAt: "2026-11-11T00:00:00.000Z", Keywords: []string{"生图", "image generation"}}
	legacy.ReviewedHash = assistant_setting.KnowledgeReviewHash(legacy)
	assert.Equal(t, "86dd6364ed59afc55263a69ddd5b94731a3a42959b54757cb459003c0689de59", legacy.ReviewedHash)
	parsed, err := assistant_setting.ParseKnowledgeEntries(entryJSON(t, legacy))
	require.NoError(t, err)
	require.Len(t, parsed, 1)
	assert.Nil(t, parsed[0].Scope)
	assert.Nil(t, parsed[0].Requires)
	assert.Empty(t, parsed[0].Kind)
	v2 := metadataEntry()
	// This vector is independently encoded with .NET UTF-8 length fields; it
	// binds punctuation, a newline, non-BMP text and all metadata dimensions.
	assert.Equal(t, "78dbe5956d9f87d228b68ae8d1c8e7ff03e181ae23448324f6740b888f4d247c", v2.ReviewedHash)
	parsed, err = assistant_setting.ParseKnowledgeEntries(entryJSON(t, v2))
	require.NoError(t, err)
	assert.Equal(t, v2, parsed[0])
	for _, variant := range []struct {
		name  string
		apply func(*assistant_setting.KnowledgeEntry)
	}{
		{"kind_only", func(e *assistant_setting.KnowledgeEntry) { e.Kind = "answer" }},
		{"scope_only", func(e *assistant_setting.KnowledgeEntry) {
			e.Scope = &assistant_setting.KnowledgeScope{Tasks: []string{"voice_client"}}
		}},
		{"requires_only", func(e *assistant_setting.KnowledgeEntry) { e.Requires = []string{"client_protocol"} }},
	} {
		t.Run(variant.name, func(t *testing.T) {
			entry := legacy
			variant.apply(&entry)
			assert.NotEqual(t, legacy.ReviewedHash, assistant_setting.KnowledgeReviewHash(entry))
			_, err := assistant_setting.ParseKnowledgeEntries(entryJSON(t, entry))
			require.Error(t, err, "adding metadata cannot inherit a v1 review")
			entry.ReviewedHash = assistant_setting.KnowledgeReviewHash(entry)
			_, err = assistant_setting.ParseKnowledgeEntries(entryJSON(t, entry))
			require.NoError(t, err)
			entry.ReviewedAt, entry.ReviewedHash = "", ""
			_, err = assistant_setting.ParseKnowledgeEntries(entryJSON(t, entry))
			require.NoError(t, err, "well-formed metadata drafts remain valid")
		})
	}
}

func TestKnowledgeMetadataRejectsUnknownNullAndInvalidLists(t *testing.T) {
	valid := metadataEntry()
	for _, test := range []struct {
		name   string
		change func(map[string]any)
	}{
		{"kind_unknown", func(m map[string]any) { m["kind"] = "PRIVATE_PROVIDER_VALUE" }},
		{"kind_empty", func(m map[string]any) { m["kind"] = "" }},
		{"kind_null", func(m map[string]any) { m["kind"] = nil }},
		{"scope_null", func(m map[string]any) { m["scope"] = nil }},
		{"scope_empty", func(m map[string]any) { m["scope"] = map[string]any{} }},
		{"scope_unknown_field", func(m map[string]any) {
			m["scope"] = map[string]any{"private_group": []string{"PRIVATE_PROVIDER_VALUE"}}
		}},
		{"requires_null", func(m map[string]any) { m["requires"] = nil }},
		{"requires_empty", func(m map[string]any) { m["requires"] = []string{} }},
		{"requires_duplicate", func(m map[string]any) { m["requires"] = []string{"client_protocol", "client_protocol"} }},
		{"requires_unknown", func(m map[string]any) { m["requires"] = []string{"PRIVATE_PROVIDER_VALUE"} }},
		{"requires_null_element", func(m map[string]any) { m["requires"] = []any{"client_protocol", nil} }},
		{"unknown_top_level", func(m map[string]any) { m["private_group"] = "PRIVATE_PROVIDER_VALUE" }},
	} {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := common.Marshal(valid)
			require.NoError(t, err)
			var fields map[string]any
			require.NoError(t, common.Unmarshal(encoded, &fields))
			// Use a draft so a failed result cannot be explained merely by an old
			// digest; the schema itself must reject unsafe/ambiguous metadata.
			delete(fields, "reviewed_at")
			delete(fields, "reviewed_hash")
			test.change(fields)
			encoded, err = common.Marshal([]map[string]any{fields})
			require.NoError(t, err)
			_, err = assistant_setting.ParseKnowledgeEntries(string(encoded))
			require.Error(t, err)
			assert.NotContains(t, err.Error(), "PRIVATE_PROVIDER_VALUE")
		})
	}
	for field, allowed := range map[string][]string{
		"surfaces":      {"site", "third_party", "official_account"},
		"tasks":         {"voice_adjust", "voice_clone", "voice_library", "voice_client", "voice_troubleshoot"},
		"protocols":     {"openai_tts", "elevenlabs"},
		"voice_origins": {"own_clone", "site_public_clone", "external_shared", "preset"},
	} {
		t.Run(field, func(t *testing.T) {
			for _, values := range []any{nil, []string{}, []string{allowed[0], allowed[0]}, []string{"PRIVATE_PROVIDER_VALUE"}, []any{allowed[0], nil}, "site"} {
				encoded, err := common.Marshal(valid)
				require.NoError(t, err)
				var fields map[string]any
				require.NoError(t, common.Unmarshal(encoded, &fields))
				delete(fields, "reviewed_at")
				delete(fields, "reviewed_hash")
				fields["scope"] = map[string]any{field: values}
				encoded, err = common.Marshal([]map[string]any{fields})
				require.NoError(t, err)
				_, err = assistant_setting.ParseKnowledgeEntries(string(encoded))
				require.Error(t, err)
			}
		})
	}
}

func TestKnowledgeMetadataChangesInvalidateReview(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*assistant_setting.KnowledgeEntry)
	}{
		{"kind", func(e *assistant_setting.KnowledgeEntry) { e.Kind = "conditions" }},
		{"surface", func(e *assistant_setting.KnowledgeEntry) { e.Scope.Surfaces = []string{"official_account"} }},
		{"task", func(e *assistant_setting.KnowledgeEntry) { e.Scope.Tasks = []string{"voice_adjust"} }},
		{"protocol", func(e *assistant_setting.KnowledgeEntry) { e.Scope.Protocols = []string{"elevenlabs"} }},
		{"voice_origin", func(e *assistant_setting.KnowledgeEntry) { e.Scope.VoiceOrigins = []string{"external_shared"} }},
		{"requirement", func(e *assistant_setting.KnowledgeEntry) { e.Requires = []string{"customization_goal"} }},
		{"array_order", func(e *assistant_setting.KnowledgeEntry) { e.Scope.Surfaces = []string{"third_party", "site"} }},
		{"remove_all_metadata", func(e *assistant_setting.KnowledgeEntry) { e.Kind = ""; e.Scope = nil; e.Requires = nil }},
	} {
		t.Run(test.name, func(t *testing.T) {
			entry := metadataEntry()
			original := entry.ReviewedHash
			test.change(&entry)
			assert.NotEqual(t, original, assistant_setting.KnowledgeReviewHash(entry))
			_, err := assistant_setting.ParseKnowledgeEntries(entryJSON(t, entry))
			require.Error(t, err)
			assert.Equal(t, "Assistant knowledge changes require a new review", err.Error())
			entry.ReviewedHash = assistant_setting.KnowledgeReviewHash(entry)
			_, err = assistant_setting.ParseKnowledgeEntries(entryJSON(t, entry))
			require.NoError(t, err)
		})
	}
}
