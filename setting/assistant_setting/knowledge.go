package assistant_setting

import (
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
)

const (
	MaxKnowledgeEntries = 50
	MaxKnowledgeBytes   = 256 * 1024
)

// KnowledgeEntry is explicitly authored public help. A valid review binds all
// model-visible text and provenance; editing an entry invalidates that review.
type KnowledgeEntry struct {
	ID           string          `json:"id"`
	Title        string          `json:"title"`
	Content      string          `json:"content"`
	SourceURL    string          `json:"source_url,omitempty"`
	Revision     int             `json:"revision"`
	Kind         string          `json:"kind,omitempty"`
	Scope        *KnowledgeScope `json:"scope,omitempty"`
	Requires     []string        `json:"requires,omitempty"`
	Keywords     []string        `json:"keywords,omitempty"`
	ReviewedAt   string          `json:"reviewed_at,omitempty"`
	ReviewedHash string          `json:"reviewed_hash,omitempty"`
}

// KnowledgeScope contains public, bounded applicability labels only. Omitted
// dimensions are unspecified; a supplied scope must contain at least one list.
type KnowledgeScope struct {
	Surfaces     []string `json:"surfaces,omitempty"`
	Tasks        []string `json:"tasks,omitempty"`
	Protocols    []string `json:"protocols,omitempty"`
	VoiceOrigins []string `json:"voice_origins,omitempty"`
}

var knowledgeKinds = []string{"answer", "procedure", "conditions", "troubleshooting"}
var knowledgeScopeValues = map[string][]string{
	"surfaces":      {"site", "third_party", "official_account"},
	"tasks":         {"voice_adjust", "voice_clone", "voice_library", "voice_client", "voice_troubleshoot"},
	"protocols":     {"openai_tts", "elevenlabs"},
	"voice_origins": {"own_clone", "site_public_clone", "external_shared", "preset"},
}
var knowledgeRequirements = []string{"customization_goal", "client_protocol", "voice_origin"}

var knowledgeIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
var knowledgeAPIKeyPattern = regexp.MustCompile(`sk-[A-Za-z0-9_-]{16,}`)
var knowledgeBearerPattern = regexp.MustCompile(`(?i)bearer\s+([A-Za-z0-9._-]{12,})`)
var knowledgeLongSecretPattern = regexp.MustCompile(`[A-Za-z0-9]{48,}`)
var knowledgeEncodedOctetPattern = regexp.MustCompile(`(?i)%[0-9a-f]{2}`)

// KnowledgeReviewHash uses length-prefixed UTF-8 fields, avoiding Go/browser
// JSON escaping differences. Entries without metadata keep the exact v1 hash.
// V2 keeps the base order, then binds kind and five count-prefixed metadata
// lists before the original keyword fields. List order is significant.
func KnowledgeReviewHash(entry KnowledgeEntry) string {
	version := "assistant-knowledge-v1"
	if entry.Kind != "" || entry.Scope != nil || entry.Requires != nil {
		version = "assistant-knowledge-v2"
	}
	fields := []string{version, entry.ID, entry.Title, entry.Content,
		entry.SourceURL, strconv.Itoa(entry.Revision), entry.ReviewedAt}
	if version == "assistant-knowledge-v2" {
		fields = append(fields, entry.Kind)
		scope := entry.Scope
		if scope == nil {
			scope = &KnowledgeScope{}
		}
		for _, values := range [][]string{scope.Surfaces, scope.Tasks, scope.Protocols, scope.VoiceOrigins, entry.Requires} {
			fields = append(fields, strconv.Itoa(len(values)))
			fields = append(fields, values...)
		}
	}
	fields = append(fields, entry.Keywords...)
	var canonical strings.Builder
	for _, field := range fields {
		canonical.WriteString(strconv.Itoa(len(field)))
		canonical.WriteByte(':')
		canonical.WriteString(field)
	}
	digest := sha256.Sum256([]byte(canonical.String()))
	return hex.EncodeToString(digest[:])
}

// ParseKnowledgeEntries validates saved configuration without retaining or
// reporting its contents in errors. Callers must additionally filter drafts.
func ParseKnowledgeEntries(raw string) ([]KnowledgeEntry, error) {
	if len(raw) > MaxKnowledgeBytes {
		return nil, common.NewMessage("Assistant knowledge catalog is too large")
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
	}
	if !strings.HasPrefix(raw, "[") {
		return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
	}
	var encoded []common.RawMessage
	if common.Unmarshal([]byte(raw), &encoded) != nil || len(encoded) > MaxKnowledgeEntries {
		return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
	}
	entries := make([]KnowledgeEntry, 0, len(encoded))
	ids := make(map[string]bool, len(encoded))
	for _, item := range encoded {
		var fields map[string]common.RawMessage
		if common.Unmarshal(item, &fields) != nil || fields == nil {
			return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
		}
		for name, value := range fields {
			if strings.TrimSpace(string(value)) == "null" {
				return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
			}
			switch name {
			case "id", "title", "content", "source_url", "revision", "keywords", "reviewed_at", "reviewed_hash", "kind", "scope", "requires":
			default:
				return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
			}
		}
		var entry KnowledgeEntry
		if common.Unmarshal(item, &entry) != nil || !knowledgeIDPattern.MatchString(entry.ID) ||
			strings.TrimSpace(entry.Title) == "" || utf8.RuneCountInString(entry.Title) > 160 ||
			strings.TrimSpace(entry.Content) == "" || utf8.RuneCountInString(entry.Content) > 2000 ||
			entry.Revision < 1 || entry.Revision > 2147483647 || len(entry.Keywords) > 20 {
			return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
		}
		if !validKnowledgeMetadata(fields, entry) {
			return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
		}
		if ids[entry.ID] {
			return nil, common.NewMessage("Assistant knowledge entry IDs must be unique")
		}
		ids[entry.ID] = true
		if strings.ContainsFunc(entry.Title, unicode.IsControl) ||
			strings.ContainsFunc(entry.Content, func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' }) {
			return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
		}
		if !ValidKnowledgeSourceURL(entry.SourceURL) {
			return nil, common.NewMessage("Assistant knowledge sources must use site-relative paths")
		}
		text := entry.ID + "\n" + entry.Title + "\n" + entry.Content + "\n" + entry.SourceURL
		for _, keyword := range entry.Keywords {
			if strings.TrimSpace(keyword) == "" || utf8.RuneCountInString(keyword) > 40 || strings.ContainsFunc(keyword, unicode.IsControl) {
				return nil, common.NewMessage("Assistant knowledge must be a valid entry list")
			}
			text += "\n" + keyword
		}
		if knowledgeContainsCredential(text) {
			return nil, common.NewMessage("Assistant knowledge must not contain credentials")
		}
		if entry.ReviewedHash == "" && entry.ReviewedAt == "" {
			entries = append(entries, entry)
			continue
		}
		if len(entry.ReviewedAt) > 64 || len(entry.ReviewedHash) != 64 || entry.ReviewedHash != KnowledgeReviewHash(entry) {
			return nil, common.NewMessage("Assistant knowledge changes require a new review")
		}
		if _, err := time.Parse(time.RFC3339, entry.ReviewedAt); err != nil {
			return nil, common.NewMessage("Assistant knowledge changes require a new review")
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

func validKnowledgeMetadata(fields map[string]common.RawMessage, entry KnowledgeEntry) bool {
	if _, exists := fields["kind"]; exists && !slices.Contains(knowledgeKinds, entry.Kind) {
		return false
	}
	if raw, exists := fields["requires"]; exists && !validKnowledgeEnumList(raw, knowledgeRequirements) {
		return false
	}
	if raw, exists := fields["scope"]; exists {
		var scope map[string]common.RawMessage
		if common.Unmarshal(raw, &scope) != nil || len(scope) == 0 {
			return false
		}
		for field, values := range scope {
			allowed, known := knowledgeScopeValues[field]
			if !known || !validKnowledgeEnumList(values, allowed) {
				return false
			}
		}
	}
	return true
}

func validKnowledgeEnumList(raw common.RawMessage, allowed []string) bool {
	var values []string
	if common.Unmarshal(raw, &values) != nil || len(values) == 0 {
		return false
	}
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		if !slices.Contains(allowed, value) || seen[value] {
			return false
		}
		seen[value] = true
	}
	return true
}

func knowledgeContainsCredential(text string) bool {
	if knowledgeAPIKeyPattern.MatchString(text) || knowledgeLongSecretPattern.MatchString(text) {
		return true
	}
	for _, match := range knowledgeBearerPattern.FindAllStringSubmatch(text, -1) {
		if !strings.EqualFold(match[1], "YOUR_API_KEY") && !strings.EqualFold(match[1], "YOUR-API-KEY") {
			return true
		}
	}
	return false
}

// ValidKnowledgeSourceURL permits optional links into this site only. URLs
// are never fetched by the knowledge layer, and query credentials are refused.
func ValidKnowledgeSourceURL(raw string) bool {
	if raw == "" {
		return true
	}
	if utf8.RuneCountInString(raw) > 500 {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.IsAbs() || parsed.Host != "" || parsed.User != nil || parsed.Opaque != "" || parsed.RawQuery != "" || parsed.ForceQuery {
		return false
	}
	current := raw
	for depth := range 6 {
		if !strings.HasPrefix(current, "/") || strings.HasPrefix(current, "//") ||
			strings.ContainsAny(current, "\\?") || strings.ContainsFunc(current, unicode.IsControl) || knowledgeContainsCredential(current) {
			return false
		}
		decoded, err := url.PathUnescape(current)
		if err != nil {
			// A literal percent from %25 is safe only after every remaining
			// valid escape has been checked. Mixed malformed/encoded data must
			// never hide a second authority or encoded credential.
			return depth > 0 && !knowledgeEncodedOctetPattern.MatchString(current)
		}
		if !utf8.ValidString(decoded) {
			return false
		}
		if decoded == current {
			return true
		}
		current = decoded
	}
	return false
}
