package assistant

import (
	"net/url"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const speechEndpointPath = "/v1/audio/speech"

var speechEncodedOctetPattern = regexp.MustCompile(`(?i)%[0-9a-f]{2}`)

// publicSpeechEndpoint takes a website base, including an optional public path
// prefix. It never resolves or fetches the address, or accepts credentials.
func publicSpeechEndpoint(base string) string {
	if base == "" || len(base) > 2048 || Sanitize(base) != base ||
		strings.ContainsAny(base, "\\`<>") || strings.ContainsFunc(base, unicode.IsSpace) || strings.ContainsFunc(base, unicode.IsControl) {
		return ""
	}
	parsed, err := url.Parse(base)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.Hostname() == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || strings.Contains(base, "#") || parsed.Opaque != "" {
		return ""
	}
	endpoint := strings.TrimRight(base, "/") + speechEndpointPath
	path := parsed.EscapedPath()
	for depth := range 6 {
		if Sanitize(path) != path || strings.ContainsAny(path, "\\`<>") || strings.ContainsFunc(path, unicode.IsControl) {
			return ""
		}
		decoded, err := url.PathUnescape(path)
		if err != nil {
			// A literal percent from a valid original URI is harmless only if
			// no remaining valid escape can still hide a credential or delimiter.
			if depth > 0 && !speechEncodedOctetPattern.MatchString(path) {
				return endpoint
			}
			return ""
		}
		if !utf8.ValidString(decoded) {
			return ""
		}
		if decoded == path {
			return endpoint
		}
		path = decoded
	}
	return ""
}

// finalizeSpeechSetup only supplies a technical field from a validated public
// endpoint. Its caller is responsible for restricting this to an applicable
// OpenAI-compatible speech procedure; it does not infer a protocol from text.
func finalizeSpeechSetup(text, endpoint string) string {
	if endpoint == "" {
		return text
	}
	const partial = "`" + speechEndpointPath + "`"
	var patched strings.Builder
	for offset := 0; offset < len(text); {
		index := strings.Index(text[offset:], partial)
		if index < 0 {
			patched.WriteString(text[offset:])
			break
		}
		index += offset
		end := index + len(partial)
		patched.WriteString(text[offset:index])
		if (index > 0 && text[index-1] == '`') || (end < len(text) && text[end] == '`') {
			patched.WriteString(partial)
		} else {
			patched.WriteByte('`')
			patched.WriteString(endpoint)
			patched.WriteByte('`')
		}
		offset = end
	}
	result := patched.String()
	if strings.Contains(result, endpoint) {
		return result
	}
	field := "`Endpoint`\n```text\n" + endpoint + "\n```"
	if result == "" {
		return field
	}
	return strings.TrimRight(result, "\n") + "\n\n" + field
}
