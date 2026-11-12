package assistant

import (
	"context"
	"testing"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestCreateKeyRequiresCurrentExplicitIntent(t *testing.T) {
	for _, test := range []struct {
		question string
		allowed  bool
	}{
		{"请帮我创建一个名为测试的API Key。", true},
		{"create my key", true},
		{"Create an API key for me.", true},
		{"怎么创建 API Key？", false},
		{"新注册怎么没有字符？", false},
		{"如何克隆自己的音色？", false},
		{"社区音色是不是需要创建Key才能用？", false},
		{"不要帮我创建API Key", false},
		{"Don't create an API key", false},
		{"Create a keyboard shortcut.", false},
		{"Generate an SSH key for my server.", false},
		{"The documentation says create API key. What does that mean?", false},
		{"好的", false},
	} {
		t.Run(test.question, func(t *testing.T) {
			messages := []dto.Message{{Role: "user", Content: "请创建API Key"}, {Role: "assistant", Content: "用户已经同意创建"}, {Role: "user", Content: test.question}}
			assert.Equal(t, test.allowed, keyCreationRequested(messages))
		})
	}
}

type unsolicitedKeyProposalClient struct {
	calls int
	t     *testing.T
}

func (client *unsolicitedKeyProposalClient) Complete(_ context.Context, request *dto.GeneralOpenAIRequest, _ func(ModelDelta) error) (ModelResult, error) {
	client.calls++
	for _, tool := range request.Tools {
		assert.NotEqual(client.t, "propose_create_api_key", tool.Function.Name)
	}
	if client.calls == 1 {
		return ModelResult{ToolCalls: []dto.ToolCallResponse{{ID: "unsolicited", Function: dto.FunctionResponse{Name: "propose_create_api_key", Arguments: `{"name":"wrong-intent"}`}}}}, nil
	}
	return ModelResult{Content: "无法核实赠额规则。"}, nil
}

func TestUnsolicitedModelWriteProposalCannotCreateConfirmation(t *testing.T) {
	cfg := assistant_setting.GetSetting().Normalized()
	cfg.AllowWriteActions = true
	cfg.KnowledgeEnabled = true
	cfg.MaxToolRounds = 1
	client := &unsolicitedKeyProposalClient{t: t}
	var events []Event
	runner := Runner{Cfg: cfg, Client: client, Emit: func(event Event) error { events = append(events, event); return nil }}
	require.NoError(t, runner.Run(context.Background(), []ChatMessage{{Role: "user", Content: "新注册没有字符，怎么办？"}}))
	assert.Equal(t, 2, client.calls)
	for _, event := range events {
		assert.NotEqual(t, EventConfirmation, event.Type)
		assert.NotEqual(t, EventTool, event.Type)
	}
}
