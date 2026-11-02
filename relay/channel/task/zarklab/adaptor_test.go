package zarklab

import (
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// 每个 preset 的提示词字段名都不同，选错字段会让提交静默丢掉用户的 prompt。
// 契约取自线上 get_preset 的真实返回。
func TestPresetPromptFieldDiscovery(t *testing.T) {
	cases := []struct {
		name     string
		contract presetContract
		want     string
	}{
		{
			name: "必填 text 参数优先",
			contract: presetContract{Params: []presetParam{
				{ID: "keyframe_image_model", Type: "select", Default: "gpt-image"},
				{ID: "hero_shot_prompt", Type: "text", Required: true},
			}},
			want: "hero_shot_prompt",
		},
		{
			name: "无必填时退回第一个 text 参数",
			contract: presetContract{Params: []presetParam{
				{ID: "scene_direction", Type: "text"},
				{ID: "image_quality", Type: "select", Required: true, Default: "medium"},
			}},
			want: "scene_direction",
		},
		{
			name: "必填 text 排在后面也应胜出",
			contract: presetContract{Params: []presetParam{
				{ID: "optional_note", Type: "text"},
				{ID: "comic_prompt", Type: "text", Required: true},
			}},
			want: "comic_prompt",
		},
		{
			name:     "没有任何 text 参数时返回空",
			contract: presetContract{Params: []presetParam{{ID: "aspect_ratio", Type: "select"}}},
			want:     "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, tc.contract.PromptField())
		})
	}
}

// 上游用 inputs[].min 表达文件必填，而不是 required 字段。
// 读错这个会让需要参考图的 preset 在纯文生图时提交到上游才失败。
func TestPresetRequiredFileCount(t *testing.T) {
	cases := []struct {
		name     string
		contract presetContract
		want     int
	}{
		{"无输入槽位", presetContract{}, 0},
		{"单槽位 min=1", presetContract{Inputs: []presetInput{{ID: "subject_image", Min: 1, Max: 1}}}, 1},
		{"单槽位 min=2", presetContract{Inputs: []presetInput{{ID: "image_references", Min: 2, Max: 6}}}, 2},
		{"多槽位累加", presetContract{Inputs: []presetInput{{Min: 1}, {Min: 2}}}, 3},
		{"槽位存在但 min=0", presetContract{Inputs: []presetInput{{ID: "inspirations", Min: 0, Max: 4}}}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, tc.contract.RequiredFileCount())
		})
	}
}

// 必填且带默认值的非文本参数必须补齐，否则上游拒绝提交。
// text 参数不能进来——它由 prompt 覆盖。
func TestPresetDefaultParams(t *testing.T) {
	contract := presetContract{Params: []presetParam{
		{ID: "image_quality", Type: "select", Required: true, Default: "medium"},
		{ID: "aspect_ratio", Type: "select", Default: "16:9"},
		{ID: "comic_prompt", Type: "text", Required: true},
		{ID: "video_mode", Type: "select", Required: true},
	}}
	got := contract.DefaultParams()
	assert.Equal(t, map[string]any{"image_quality": "medium"}, got,
		"只应补齐必填且有默认值的非文本参数")
}

// MCP 把工具返回值包在 result.content[].text 里，需要二次解析。
func TestDecodeToolResult(t *testing.T) {
	t.Run("正常拆包", func(t *testing.T) {
		body := []byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text",` +
			`"text":"{\"success\":true,\"run_id\":\"mcp-abc\",\"status\":\"starting\"}"}]}}`)
		var got submitResult
		require.NoError(t, decodeToolResult(body, &got))
		assert.True(t, got.Success)
		assert.Equal(t, "mcp-abc", got.RunID)
	})

	t.Run("JSON-RPC 错误应上报", func(t *testing.T) {
		body := []byte(`{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad preset"}}`)
		var got submitResult
		err := decodeToolResult(body, &got)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "bad preset")
	})

	t.Run("isError 为真时不应当作成功", func(t *testing.T) {
		body := []byte(`{"jsonrpc":"2.0","id":1,"result":{"isError":true,` +
			`"content":[{"type":"text","text":"quota exhausted"}]}}`)
		var got submitResult
		require.Error(t, decodeToolResult(body, &got))
	})
}

// 状态映射错误会让任务卡在轮询里不结算，或把进行中误判为成功。
func TestParseTaskResultStatusMapping(t *testing.T) {
	a := &TaskAdaptor{}
	cases := []struct {
		upstream string
		want     string
	}{
		{"starting", model.TaskStatusSubmitted},
		{"queued", model.TaskStatusSubmitted},
		{"running", model.TaskStatusInProgress},
		{"reviewing", model.TaskStatusInProgress},
		{"complete", model.TaskStatusSuccess},
		{"failed", model.TaskStatusFailure},
		{"cancelled", model.TaskStatusFailure},
	}
	for _, tc := range cases {
		t.Run(tc.upstream, func(t *testing.T) {
			body, err := common.Marshal(pollResult{
				RunID:       "mcp-1",
				Status:      tc.upstream,
				ResolvedURL: "https://example.invalid/a.png",
			})
			require.NoError(t, err)
			info, err := a.ParseTaskResult(nil, nil, body)
			require.NoError(t, err)
			assert.Equal(t, tc.want, info.Status)
			if tc.want == model.TaskStatusSuccess {
				assert.Equal(t, "https://example.invalid/a.png", info.Url)
			}
		})
	}

	t.Run("未知状态应报错而非静默通过", func(t *testing.T) {
		body, err := common.Marshal(pollResult{Status: "teleporting"})
		require.NoError(t, err)
		_, err = a.ParseTaskResult(nil, nil, body)
		require.Error(t, err)
	})
}

// 结算必须用上游回传的真实 credits_used。
// 预扣不能用 preset 报价：UI 计价与 API 实扣差约 1000 倍
// （实测 comic_style 报价 59，实扣 0.05875）。
func TestAdjustBillingOnCompleteUsesActualCredits(t *testing.T) {
	a := &TaskAdaptor{}

	t.Run("按实际消耗换算", func(t *testing.T) {
		data, err := common.Marshal(pollResult{
			Status: "complete",
			Usage:  &runUsage{CreditsUsed: 0.05875, BillingMode: "api"},
		})
		require.NoError(t, err)
		got := a.AdjustBillingOnComplete(&model.Task{TaskID: "t1", Data: data}, &relaycommon.TaskInfo{})
		assert.Equal(t, common.QuotaFromFloat(0.05875*common.QuotaPerUnit), got)
		assert.Positive(t, got)
	})

	t.Run("没有 usage 时保持预扣不变", func(t *testing.T) {
		data, err := common.Marshal(pollResult{Status: "complete"})
		require.NoError(t, err)
		assert.Zero(t, a.AdjustBillingOnComplete(&model.Task{Data: data}, &relaycommon.TaskInfo{}))
	})

	t.Run("空任务不应 panic", func(t *testing.T) {
		assert.Zero(t, a.AdjustBillingOnComplete(nil, &relaycommon.TaskInfo{}))
	})
}

// 没实现 OpenAIVideoConverter 的话，GET /v1/videos/{id} 会直接返回 not_implemented。
func TestConvertToOpenAIVideo(t *testing.T) {
	a := &TaskAdaptor{}

	t.Run("成功任务应带出产物直链", func(t *testing.T) {
		data, err := common.Marshal(pollResult{
			Status:      "complete",
			ResolvedURL: "https://example.invalid/out.png",
		})
		require.NoError(t, err)
		raw, err := a.ConvertToOpenAIVideo(&model.Task{
			TaskID:   "task_x",
			Status:   model.TaskStatusSuccess,
			Progress: "100%",
			Data:     data,
		})
		require.NoError(t, err)

		var got map[string]any
		require.NoError(t, common.Unmarshal(raw, &got))
		assert.Equal(t, "task_x", got["id"])
		assert.Contains(t, string(raw), "https://example.invalid/out.png")
	})

	t.Run("失败任务应带出错误原因", func(t *testing.T) {
		data, err := common.Marshal(pollResult{Status: "failed", Error: "upstream refused"})
		require.NoError(t, err)
		raw, err := a.ConvertToOpenAIVideo(&model.Task{
			TaskID: "task_y", Status: model.TaskStatusFailure, Data: data})
		require.NoError(t, err)
		assert.Contains(t, string(raw), "upstream refused")
	})
}

// 同步图片接口按模型名分流：通用名走 zark_ai 自由生成，
// 具体 preset 名走 run_preset。分流错了会调到不存在的工具或丢掉 preset 语义。
func TestSyncAdaptorRoutesByModelName(t *testing.T) {
	cases := []struct {
		model    string
		wantTool string
	}{
		{FreeformImageModel, "zark_ai"},
		{FreeformVideoModel, "zark_ai"},
		{"", "zark_ai"},
	}
	for _, tc := range cases {
		t.Run("model="+tc.model, func(t *testing.T) {
			a := &Adaptor{}
			got, err := a.ConvertImageRequest(nil,
				&relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{}},
				dto.ImageRequest{Model: tc.model, Prompt: "a red cube"})
			require.NoError(t, err)
			req, ok := got.(rpcRequest)
			require.True(t, ok, "应返回 JSON-RPC 请求体")
			assert.Equal(t, "tools/call", req.Method)
			params, ok := req.Params.(toolCallParams)
			require.True(t, ok)
			assert.Equal(t, tc.wantTool, params.Name)
			assert.Equal(t, true, params.Arguments["wait"], "同步接口必须 wait=true")
			assert.Equal(t, "a red cube", params.Arguments["prompt"])
		})
	}

	t.Run("空 prompt 应被拒绝", func(t *testing.T) {
		a := &Adaptor{}
		_, err := a.ConvertImageRequest(nil,
			&relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{}},
			dto.ImageRequest{Model: FreeformImageModel})
		require.Error(t, err)
	})
}

// 需要参考图的 preset 不能走同步图片接口——那条路径没有上传文件的入口，
// 必须给出明确指引而不是让请求打到上游才失败。
func TestSyncAdaptorRejectsPresetNeedingFiles(t *testing.T) {
	contracts.put("needs_files", &presetContract{
		ID:     "needs_files",
		Inputs: []presetInput{{ID: "subject_image", Min: 1, Max: 1}},
		Params: []presetParam{{ID: "scene_direction", Type: "text"}},
	})
	a := &Adaptor{}
	_, err := a.ConvertImageRequest(nil,
		&relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{
			UpstreamModelName: "needs_files"}},
		dto.ImageRequest{Model: "needs_files", Prompt: "hi"})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "input image")
}

// zark_ai 没有模型参数，只能在 prompt 里点名（实测 agent 会照做）。
// 指令没拼进 prompt 的话，用户选了模型也是白选。
func TestModelDirectiveInjection(t *testing.T) {
	cases := []struct {
		model     string
		wantMatch string
	}{
		{"zark-image-nano-banana-pro", "Use the nano-banana-pro model."},
		{"zark-image-gpt-image", "Use the gpt-image model."},
		{"zark-image-kling-image", "Use the kling-image model."},
		{"zark-video-veo-3-1", "Use the veo_3_1 model."},
		{"zark-video-seedance-2", "Use the seedance_2 model."},
	}
	for _, tc := range cases {
		t.Run(tc.model, func(t *testing.T) {
			a := &Adaptor{}
			got, err := a.ConvertImageRequest(nil,
				&relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{}},
				dto.ImageRequest{Model: tc.model, Prompt: "a red cube"})
			require.NoError(t, err)
			params := got.(rpcRequest).Params.(toolCallParams)
			assert.Equal(t, "zark_ai", params.Name)
			prompt, _ := params.Arguments["prompt"].(string)
			assert.True(t, strings.HasPrefix(prompt, tc.wantMatch),
				"prompt 应以模型指令开头，实际: %s", prompt)
			assert.Contains(t, prompt, "a red cube", "原始提示词不能被吃掉")
		})
	}

	t.Run("通用名不注入指令", func(t *testing.T) {
		a := &Adaptor{}
		got, err := a.ConvertImageRequest(nil,
			&relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{}},
			dto.ImageRequest{Model: FreeformImageModel, Prompt: "a red cube"})
		require.NoError(t, err)
		params := got.(rpcRequest).Params.(toolCallParams)
		assert.Equal(t, "a red cube", params.Arguments["prompt"])
		assert.Empty(t, a.requestedModel)
	})
}

// 上游返回的模型标识可能带版本后缀，全等比对会误报。
func TestModelMatches(t *testing.T) {
	cases := []struct {
		requested, actual string
		want              bool
	}{
		{"nano-banana-pro", "nano-banana-pro", true},
		{"nano-banana-pro", "nano-banana-pro-2026", true},
		{"gpt-image", "gpt-image-1", true},
		{"nano-banana-pro", "gpt-image", false},
		{"", "gpt-image", true},
		{"gpt-image", "", true},
	}
	for _, tc := range cases {
		assert.Equal(t, tc.want, modelMatches(tc.requested, tc.actual),
			"requested=%s actual=%s", tc.requested, tc.actual)
	}
}

// 每个对外模型名都必须能翻译成上游标识，否则用户选了却没效果。
func TestAllExposedModelsResolve(t *testing.T) {
	for _, name := range FreeformModelNames() {
		if name == FreeformImageModel || name == FreeformVideoModel {
			continue
		}
		upstream, ok := upstreamModelFor(name)
		assert.True(t, ok, "模型名 %s 无法翻译", name)
		assert.NotEmpty(t, upstream)
	}
	assert.True(t, isFreeformModel(FreeformImageModel))
	assert.True(t, isFreeformModel("zark-image-nano-banana-pro"))
	assert.False(t, isFreeformModel("comic_style"), "preset 名不应走自由生成路径")
}

// 输入槽位是具名的，不是位置参数；超出 max 必须截断，否则上游报错。
func TestBuildInputs(t *testing.T) {
	contract := &presetContract{Inputs: []presetInput{{ID: "image_references", Min: 2, Max: 2}}}
	got := buildInputs(contract, []string{"a.png", "b.png", "c.png"})
	assert.Equal(t, map[string]any{"image_references": []string{"a.png", "b.png"}}, got)

	assert.Nil(t, buildInputs(&presetContract{}, []string{"a.png"}),
		"没有输入槽位时不应构造 inputs")
}
