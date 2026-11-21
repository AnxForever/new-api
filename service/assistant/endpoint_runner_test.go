package assistant

import (
	"context"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type relativeSpeechEndpointClient struct{ calls int }

type emptyFinalReplyClient struct{ streamedText string }

func (client emptyFinalReplyClient) Complete(_ context.Context, _ *dto.GeneralOpenAIRequest, emit func(ModelDelta) error) (ModelResult, error) {
	if client.streamedText != "" {
		if err := emit(ModelDelta{Text: client.streamedText}); err != nil {
			return ModelResult{}, err
		}
	}
	return ModelResult{}, nil
}

func TestRunnerDoesNotPresentEmptyReplyAsSuccessfulAnswer(t *testing.T) {
	for _, tc := range []struct {
		name, text string
		wantError  bool
	}{
		{"empty final", "", true},
		{"whitespace only", " \n\t", true},
		{"streamed answer without accumulated content", "The request uses the image workspace.", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := assistant_setting.GetSetting().Normalized()
			cfg.KnowledgeEnabled = false
			trace := &TurnTrace{}
			var events []Event
			runner := Runner{Cfg: cfg, Client: emptyFinalReplyClient{tc.text}, Trace: trace, Emit: func(e Event) error {
				events = append(events, e)
				return nil
			}}
			err := runner.Run(context.Background(), []ChatMessage{{Role: "user", Content: "Explain the current pricing units."}})
			if tc.wantError {
				var failure *Error
				require.ErrorAs(t, err, &failure)
				assert.Equal(t, CodeModelUnavailable, failure.Code)
				assert.Empty(t, trace.FinishReason, "the HTTP layer must record failure instead of stop")
				for _, event := range events {
					assert.NotEqual(t, EventDone, event.Type)
				}
			} else {
				require.NoError(t, err)
				assert.Equal(t, "stop", trace.FinishReason)
			}
		})
	}
}

func (client *relativeSpeechEndpointClient) Complete(_ context.Context, _ *dto.GeneralOpenAIRequest, emit func(ModelDelta) error) (ModelResult, error) {
	client.calls++
	text := "Endpoint: `/v1/audio/speech`; use your own site token."
	if err := emit(ModelDelta{Text: text}); err != nil {
		return ModelResult{}, err
	}
	return ModelResult{Content: text}, nil
}

func TestRunnerMakesReviewedSpeechEndpointCopyable(t *testing.T) {
	cfg := assistant_setting.GetSetting().Normalized()
	cfg.KnowledgeEnabled = true
	cfg.KnowledgeEntries = reviewedScopedKnowledge(t, assistant_setting.KnowledgeEntry{
		Title: "第三方TTS客户端配置", Content: "使用自己的克隆和兼容模型配置OpenAI兼容TTS。", Kind: "procedure", Keywords: []string{"客户端配置"},
		Scope: &assistant_setting.KnowledgeScope{Tasks: []string{"voice_client"}, Protocols: []string{"openai_tts"}},
	})
	for _, base := range []string{"https://support.example.invalid", "https://fixture-user@example.invalid", "https://example.invalid?token=private", "javascript:alert(1)"} {
		t.Run(base, func(t *testing.T) {
			client := &relativeSpeechEndpointClient{}
			var text strings.Builder
			runner := Runner{Cfg: cfg, BaseURL: base, Client: client, Emit: func(event Event) error {
				if event.Type == EventDelta {
					text.WriteString(event.Data.(map[string]string)["text"])
				}
				return nil
			}}
			require.NoError(t, runner.Run(context.Background(), []ChatMessage{{Role: "user", Content: "OpenAI-compatible TTS客户端配置怎么填？"}}))
			if base == "https://support.example.invalid" {
				assert.Equal(t, 1, client.calls)
				assert.Contains(t, text.String(), "https://support.example.invalid/v1/audio/speech")
				assert.NotContains(t, text.String(), "`/v1/audio/speech`", "a bare path must not be presented as a complete URL")
			} else {
				assert.Zero(t, client.calls)
				// The question is Chinese, so the fallback text a client without
				// i18n shows must be Chinese too; message_key stays the English
				// catalog key for the web panel.
				assert.Equal(t, clientSetupUnavailableChinese, text.String())
				assert.NotContains(t, text.String(), base)
			}
		})
	}
}
