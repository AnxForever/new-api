package assistant

import (
	"encoding/base64"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
)

func testAssistantConfig() assistant_setting.AssistantSetting {
	return assistant_setting.AssistantSetting{
		MaxHistoryMessages: 12,
		MaxInputChars:      2000,
	}
}

func testPNGDataURL(payload int) string {
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(make([]byte, payload))
}

func TestBuildMessagesAcceptsScreenshotOnLatestQuestion(t *testing.T) {
	image := testPNGDataURL(32)
	messages, err := BuildMessages(testAssistantConfig(), []ChatMessage{
		{Role: "user", Content: "这是一张设置截图", Images: []string{image}},
	})
	if err != nil {
		t.Fatalf("BuildMessages returned an error: %v", err)
	}
	if len(messages) != 2 {
		t.Fatalf("expected system + user messages, got %d", len(messages))
	}
	parts, ok := messages[1].Content.([]any)
	if !ok || len(parts) != 2 {
		t.Fatalf("expected text + image parts, got %#v", messages[1].Content)
	}
	if messages[1].StringContent() != "这是一张设置截图" {
		t.Fatalf("text part was not readable: %q", messages[1].StringContent())
	}
	imagePart, ok := parts[1].(map[string]any)
	if !ok || imagePart["type"] != dto.ContentTypeImageURL {
		t.Fatalf("expected an image_url part, got %#v", parts[1])
	}
}

func TestBuildMessagesAllowsScreenshotWithoutTypedText(t *testing.T) {
	messages, err := BuildMessages(testAssistantConfig(), []ChatMessage{
		{Role: "user", Images: []string{testPNGDataURL(8)}},
	})
	if err != nil {
		t.Fatalf("a screenshot without text should be accepted: %v", err)
	}
	if got := messages[1].StringContent(); got != EmptyQuestionWithImage {
		t.Fatalf("expected the placeholder question, got %q", got)
	}
}

func TestBuildMessagesDropsImagesFromEarlierTurns(t *testing.T) {
	messages, err := BuildMessages(testAssistantConfig(), []ChatMessage{
		{Role: "user", Content: "第一张", Images: []string{testPNGDataURL(8)}},
		{Role: "assistant", Content: "看到了"},
		{Role: "user", Content: "第二张", Images: []string{testPNGDataURL(8)}},
	})
	if err != nil {
		t.Fatalf("BuildMessages returned an error: %v", err)
	}
	if _, ok := messages[1].Content.(string); !ok {
		t.Fatalf("an older user message must keep text-only content")
	}
	if _, ok := messages[3].Content.([]any); !ok {
		t.Fatalf("the newest user message must keep its screenshot")
	}
}

func TestBuildMessagesRejectsInvalidImages(t *testing.T) {
	cases := map[string]ChatMessage{
		"assistant role": {Role: "assistant", Content: "text", Images: []string{testPNGDataURL(8)}},
		"not an image":   {Role: "user", Content: "text", Images: []string{"data:text/plain;base64,aGVsbG8="}},
		"remote url":     {Role: "user", Content: "text", Images: []string{"https://example.invalid/a.png"}},
		"too many":       {Role: "user", Content: "text", Images: []string{testPNGDataURL(8), testPNGDataURL(8), testPNGDataURL(8)}},
		"too large":      {Role: "user", Content: "text", Images: []string{testPNGDataURL(MaxChatImageBytes + 1)}},
		"total too big": {Role: "user", Content: "text",
			Images: []string{testPNGDataURL(MaxChatImageBytes), testPNGDataURL(MaxChatImageBytes)}},
	}
	for name, message := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := BuildMessages(testAssistantConfig(), []ChatMessage{message}); err == nil {
				t.Fatalf("expected the message to be rejected")
			}
		})
	}
}

func TestBuildMessagesRejectsOversizedEncodedImageBeforeDecoding(t *testing.T) {
	// One base64 character over the ceiling must fail without decoding the
	// whole payload.
	oversized := "data:image/png;base64," + strings.Repeat("A", (MaxChatImageBytes*4)/3+16)
	if _, err := BuildMessages(testAssistantConfig(), []ChatMessage{
		{Role: "user", Content: "text", Images: []string{oversized}},
	}); err == nil {
		t.Fatal("expected an oversized encoded image to be rejected")
	}
}
