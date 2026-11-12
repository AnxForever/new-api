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

// ChatMessage is the only client-supplied conversation shape.
type ChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type ChatRequest struct {
	Messages []ChatMessage `json:"messages"`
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
