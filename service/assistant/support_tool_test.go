package assistant

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestHumanSupportToolOnlyExistsWhenEnabled(t *testing.T) {
	disabled := assistant_setting.AssistantSetting{}
	for _, spec := range ToolSpecs(disabled) {
		assert.NotEqual(t, "request_human_support", spec.Function.Name,
			"a closed support gate must not advertise the handoff tool")
	}
	_, found := LookupTool(disabled, "request_human_support")
	assert.False(t, found)

	enabled := assistant_setting.AssistantSetting{SupportEnabled: true}
	names := make([]string, 0, len(ToolSpecs(enabled)))
	for _, spec := range ToolSpecs(enabled) {
		names = append(names, spec.Function.Name)
	}
	assert.Contains(t, names, "request_human_support")
	// Read-only tools must not disappear when support is turned on.
	assert.Contains(t, names, "get_my_balance")

	spec, found := LookupTool(enabled, "request_human_support")
	require.True(t, found)
	assert.False(t, spec.Write, "handing a question to the owner is not an account write")
}

func TestHumanSupportToolRejectsUnusableQuestions(t *testing.T) {
	spec, found := LookupTool(assistant_setting.AssistantSetting{SupportEnabled: true}, "request_human_support")
	require.True(t, found)

	_, err := spec.Execute(context.Background(),
		toolEnv{Cfg: assistant_setting.AssistantSetting{}, UserID: 1},
		json.RawMessage(`{"question":"充值没到账"}`))
	require.Error(t, err, "executing with the gate closed must fail, not create a ticket")

	_, err = spec.Execute(context.Background(),
		toolEnv{Cfg: assistant_setting.AssistantSetting{SupportEnabled: true}, UserID: 1},
		json.RawMessage(`{"question":"   "}`))
	var toolErr *ToolError
	require.ErrorAs(t, err, &toolErr)
}
