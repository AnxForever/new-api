package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

const (
	maxToolCallsPerRound = 4
	maxToolResultBytes   = 8 * 1024
)

// Run executes one assistant turn: model call, tool rounds, then the final
// answer. Write tools only emit a confirmation event; they never execute here.
func (r *Runner) Run(ctx context.Context, history []ChatMessage) error {
	messages, err := BuildMessages(r.Cfg, history)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if voiceVerificationRequested(messages) {
		if r.Cfg.KnowledgeEnabled {
			if err := r.Emit(Event{Type: EventSources, Data: map[string]any{"sources": []KnowledgeSource{}}}); err != nil {
				return err
			}
		}
		if err := r.Emit(Event{Type: EventDelta, Data: map[string]string{
			"text":        localizeClarification(VoiceVerificationUnavailableMessage, latestUserText(messages)),
			"message_key": VoiceVerificationUnavailableMessage,
		}}); err != nil {
			return err
		}
		return r.finish("stop")
	}
	speechEndpoint := ""
	if r.Cfg.KnowledgeEnabled {
		selection := SelectKnowledge(r.Cfg.KnowledgeEntries, messages)
		if selection.SetupProtocol == "openai_tts" {
			speechEndpoint = publicSpeechEndpoint(r.BaseURL)
			if speechEndpoint == "" {
				selection = KnowledgeSelection{Sources: []KnowledgeSource{}, ContextJSON: common.RawMessage(`{"passages":[]}`), Clarification: ClientSetupUnavailableMessage}
			}
		}
		messages[0].Content = assistantSystemPrompt(r.Cfg, knowledgeSystemContext(selection))
		r.traceSources(selection.Sources)
		if err := r.Emit(Event{Type: EventSources, Data: struct {
			Sources []KnowledgeSource `json:"sources"`
		}{selection.Sources}}); err != nil {
			return err
		}
		if selection.Clarification != "" {
			// `text` is what a client shows when it cannot resolve message_key;
			// it must be in the language the user wrote in. message_key stays the
			// English catalog key so the web panel keeps translating it.
			if err := r.Emit(Event{Type: EventDelta, Data: map[string]string{
				"text": localizeClarification(selection.Clarification, latestUserText(messages)), "message_key": selection.Clarification,
			}}); err != nil {
				return err
			}
			return r.finish("stop")
		}
	}
	env := toolEnv{Cfg: r.Cfg, UserID: r.UserID, BaseURL: r.BaseURL}
	// A model-selected proposal cannot manufacture user intent. Even when
	// writes are enabled globally, only an explicit request offers this tool.
	turnCfg := r.Cfg
	turnCfg.AllowWriteActions = turnCfg.AllowWriteActions && keyCreationRequested(messages)
	tools := ToolSpecs(turnCfg)

	for round := 0; round <= r.Cfg.MaxToolRounds; round++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		request := r.buildRequest(messages, tools)
		if round == r.Cfg.MaxToolRounds {
			// The last model call can summarize earlier tool results, but cannot
			// open another tool round (including when max_tool_rounds is zero).
			request.ToolChoice = "none"
		}
		var buffered strings.Builder
		streamedText := false
		result, err := r.Client.Complete(ctx, request, func(delta ModelDelta) error {
			if delta.Text == "" {
				return nil
			}
			streamedText = streamedText || strings.TrimSpace(delta.Text) != ""
			if r.Cfg.KnowledgeEnabled {
				buffered.WriteString(delta.Text)
				return nil
			}
			return r.Emit(Event{Type: EventDelta, Data: map[string]string{"text": Sanitize(delta.Text)}})
		})
		if err != nil {
			return err
		}

		if len(result.ToolCalls) == 0 {
			text := result.Content
			if buffered.Len() > 0 {
				text = buffered.String()
			}
			if speechEndpoint != "" && strings.TrimSpace(text) != "" {
				text = finalizeSpeechSetup(text, speechEndpoint)
			}
			if r.Cfg.KnowledgeEnabled && strings.TrimSpace(text) != "" {
				if err := r.Emit(Event{Type: EventDelta, Data: map[string]string{"text": Sanitize(text)}}); err != nil {
					return err
				}
			}
			if strings.TrimSpace(text) == "" && !streamedText {
				// Use the existing localized error frame. Empty output is not an
				// answer and must not acquire solved-feedback controls or a stop
				// transcript result. Do not retry an uncertain upstream call here.
				return NewError(CodeModelUnavailable, "Assistant could not respond. Please try again.")
			}
			return r.finish("stop")
		}
		if round == r.Cfg.MaxToolRounds {
			break
		}

		if len(result.ToolCalls) > maxToolCallsPerRound {
			result.ToolCalls = result.ToolCalls[:maxToolCallsPerRound]
		}
		assistantMessage := dto.Message{Role: "assistant"}
		if result.Content != "" {
			assistantMessage.Content = Sanitize(result.Content)
		}
		assistantMessage.SetToolCalls(result.ToolCalls)
		messages = append(messages, assistantMessage)

		writeCalls := 0
		for _, call := range result.ToolCalls {
			if err := ctx.Err(); err != nil {
				return err
			}
			spec, found := LookupTool(turnCfg, call.Function.Name)
			if !found {
				messages = append(messages, toolResultMessage(call.ID, map[string]any{
					"ok": false, "error": "unknown_tool",
				}))
				continue
			}
			r.traceTool(spec.Name)
			if spec.Write {
				writeCalls++
				if writeCalls > 1 {
					messages = append(messages, toolResultMessage(call.ID, map[string]any{
						"ok": false, "error": "only_one_write_per_turn",
					}))
					continue
				}
			}

			if err := r.Emit(Event{Type: EventTool, Data: map[string]any{"name": spec.Name, "status": "running"}}); err != nil {
				return err
			}
			outcome, err := spec.Execute(ctx, env, json.RawMessage(call.Function.Arguments))
			if err != nil {
				messages = append(messages, toolResultMessage(call.ID, map[string]any{
					"ok": false, "error": "tool_failed", "message": safeToolMessage(err),
				}))
				if err := r.Emit(Event{Type: EventTool, Data: map[string]any{"name": spec.Name, "status": "failed"}}); err != nil {
					return err
				}
				continue
			}

			payload, marshalErr := common.Marshal(outcome.ModelContent)
			if marshalErr != nil {
				payload = []byte(`{"ok":false,"error":"tool_failed"}`)
			}
			if len(payload) > maxToolResultBytes {
				payload = []byte(`{"ok":false,"error":"tool_result_too_large"}`)
			}
			toolMessage := toolResultMessage(call.ID, json.RawMessage(payload))
			messages = append(messages, toolMessage)
			if err := r.Emit(Event{Type: EventTool, Data: map[string]any{"name": spec.Name, "status": "completed"}}); err != nil {
				return err
			}
			// The handoff card appears as soon as the ticket exists; the model's
			// prose afterwards only confirms it.
			if outcome.Support != nil {
				if err := r.Emit(Event{Type: EventDelta, Data: map[string]any{
					"support": map[string]any{
						"ticket_id":      outcome.Support.TicketID,
						"cooldown_until": outcome.Support.CooldownUntil,
					},
				}}); err != nil {
					return err
				}
			}

			if outcome.Pending != nil {
				if err := r.Emit(Event{Type: EventConfirmation, Data: map[string]any{
					"action_id":  outcome.Pending.ActionID,
					"nonce":      outcome.Pending.Nonce,
					"kind":       outcome.Pending.Kind,
					"summary":    outcome.Pending.Summary,
					"expires_at": outcome.Pending.ExpiresAt,
				}}); err != nil {
					return err
				}
				return r.finish("confirmation")
			}
		}
	}

	_ = r.Emit(Event{Type: EventDelta, Data: map[string]string{
		"text": "The assistant reached its tool limit. Please ask a more specific question or open the relevant page.",
	}})
	return r.finish("tool_round_limit")
}

func keyCreationRequested(messages []dto.Message) bool {
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role != "user" {
			continue
		}
		text := strings.ToLower(messages[i].StringContent())
		if !containsKnowledgePhrase(text, "api key", "api-key", "apikey", "api密钥", "api 密钥", "密钥", "本站令牌", "api令牌", "api 令牌", "create my key") ||
			containsKnowledgePhrase(text, "ssh", "keyboard", "快捷键", "按键", "密钥对", "公钥", "私钥", "keypair", "key pair") ||
			containsKnowledgePhrase(text, "不要", "不需要", "不用", "别创建", "别新建", "do not", "don't", "never ") ||
			!positiveKnowledgePhrase(text, "创建", "新建", "生成", "create", "generate") {
			return false
		}
		// Asking how/why/whether to create is guidance, not a request to act.
		if containsKnowledgePhrase(text, "怎么", "如何", "是否", "要不要", "需要", "文档", "解释", "什么意思", "什么是", "how ", "why ", "should ", "do i ", "what does", "explain", "documentation", "meaning") {
			return false
		}
		return true
	}
	return false
}

func (r *Runner) buildRequest(messages []dto.Message, tools []dto.ToolCallRequest) *dto.GeneralOpenAIRequest {
	stream := false
	maxTokens := uint(r.Cfg.MaxOutputTokens)
	temperature := r.Cfg.Temperature
	return &dto.GeneralOpenAIRequest{
		Model:       r.Cfg.Model,
		Messages:    messages,
		Stream:      &stream,
		MaxTokens:   &maxTokens,
		Temperature: &temperature,
		Tools:       tools,
		ToolChoice:  "auto",
	}
}

func toolResultMessage(callID string, payload any) dto.Message {
	data, err := common.Marshal(payload)
	if err != nil {
		data = []byte(`{"ok":false,"error":"tool_failed"}`)
	}
	return dto.Message{Role: "tool", ToolCallId: callID, Content: Sanitize(string(data))}
}

func safeToolMessage(err error) string {
	var toolErr *ToolError
	if errors.As(err, &toolErr) {
		return toolErr.Message
	}
	return "tool execution failed"
}
