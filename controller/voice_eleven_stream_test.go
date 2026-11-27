package controller

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
)

// The stream-input socket spends the caller's quota, so a page on another site
// must not be able to open one on the strength of the browser's own credentials.
// Non-browser clients send no Origin, and the dashboard is same-host; a
// cross-origin page is only let in when it supplies a key of its own.
func TestElevenStreamOriginAllowed(t *testing.T) {
	cases := []struct {
		name   string
		origin string
		apiKey string
		want   bool
	}{
		{name: "no origin is a non-browser caller", want: true},
		{name: "same host", origin: "https://anxforever.shop", want: true},
		{name: "same host with port", origin: "http://127.0.0.1:3000", want: true},
		{name: "cross origin without a key", origin: "https://evil.example", want: false},
		{name: "cross origin with a key", origin: "https://app.example", apiKey: "sk-own", want: true},
		{name: "origin without a host", origin: "null", want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			host := "127.0.0.1:3000"
			if tc.name == "same host" {
				host = "anxforever.shop"
			}
			r, err := http.NewRequest(http.MethodGet, "http://"+host+"/v1/text-to-speech/abc/stream-input", nil)
			if err != nil {
				t.Fatalf("build request: %v", err)
			}
			r.Host = host
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			if tc.apiKey != "" {
				r.Header.Set("xi-api-key", tc.apiKey)
			}
			assert.Equal(t, tc.want, elevenStreamOriginAllowed(r))
		})
	}
}
