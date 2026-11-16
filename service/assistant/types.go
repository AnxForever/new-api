package assistant

import (
	"context"
	"time"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
)

// Error codes shared with the HTTP layer and the frontend.
const (
	CodeDisabled         = "assistant_disabled"
	CodeInvalidRequest   = "invalid_request"
	CodeDailyLimit       = "daily_limit_reached"
	CodeBusy             = "assistant_busy"
	CodeModelUnavailable = "model_unavailable"
	CodeTimeout          = "assistant_timeout"
	CodeSupportLimit     = "support_limit_reached"
)

// Error is a user-facing assistant failure. Message must never contain
// upstream details, channel names or credentials.
type Error struct {
	Code    string
	Message string
	ResetAt time.Time
}

func (e *Error) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

func NewError(code, message string) *Error {
	return &Error{Code: code, Message: message}
}

// ChatMessage is the only client-supplied conversation shape. Images are
// data: URLs (PNG, JPEG or WebP) and are accepted only on user messages; the
// builder forwards the latest user message's images to the model and drops
// older ones so replaying a long conversation stays bounded.
type ChatMessage struct {
	Role    string   `json:"role"`
	Content string   `json:"content"`
	Images  []string `json:"images,omitempty"`
}

type ChatRequest struct {
	Messages []ChatMessage `json:"messages"`
	// ConversationId groups turns for the operator's nightly review. TurnId is
	// the browser-side id that also keys assistant_feedback, so a transcript
	// row and the user's rating can be joined.
	ConversationId string `json:"conversation_id"`
	TurnId         string `json:"turn_id"`
}

// ModelDelta is streamed upstream output for one chunk.
type ModelDelta struct {
	Text      string
	ToolCalls []dto.ToolCallResponse
}

// ModelResult is the accumulated model output for one round.
type ModelResult struct {
	Content      string
	ToolCalls    []dto.ToolCallResponse
	FinishReason string
}

// ModelClient abstracts the relay call so the agent loop is testable.
type ModelClient interface {
	Complete(ctx context.Context, req *dto.GeneralOpenAIRequest, onDelta func(ModelDelta) error) (ModelResult, error)
}

// Event is one SSE event sent to the browser.
type Event struct {
	Type string `json:"type"`
	Data any    `json:"data"`
}

type Emitter func(Event) error

type KnowledgeSource struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	URL        string `json:"url,omitempty"`
	Revision   int    `json:"revision"`
	ReviewedAt string `json:"reviewed_at"`
}

// Runner executes one assistant turn, including tool rounds.
type Runner struct {
	Cfg     assistant_setting.AssistantSetting
	UserID  int
	BaseURL string
	Client  ModelClient
	Emit    Emitter
	// Trace is filled in while the turn runs so the HTTP layer can persist one
	// telemetry row. It is optional and never sent to the browser.
	Trace *TurnTrace
}

// TurnTrace is the per-turn telemetry the controller persists. FinishReason is
// empty when Run returned an error; the caller then records the error code.
type TurnTrace struct {
	Sources      []string
	Tools        []string
	FinishReason string
}

func (r *Runner) traceSources(sources []KnowledgeSource) {
	if r.Trace == nil {
		return
	}
	ids := make([]string, 0, len(sources))
	for _, source := range sources {
		ids = append(ids, source.ID)
	}
	r.Trace.Sources = ids
}

func (r *Runner) traceTool(name string) {
	if r.Trace == nil || len(r.Trace.Tools) >= 16 {
		return
	}
	r.Trace.Tools = append(r.Trace.Tools, name)
}

// finish records the reason and emits the terminal event with it.
func (r *Runner) finish(reason string) error {
	if r.Trace != nil {
		r.Trace.FinishReason = reason
	}
	return r.Emit(Event{Type: EventDone, Data: map[string]any{"finish_reason": reason}})
}

const (
	EventMeta         = "meta"
	EventSources      = "sources"
	EventDelta        = "delta"
	EventTool         = "tool"
	EventConfirmation = "confirmation"
	EventDone         = "done"
	EventError        = "assistant_error"
)
