package assistant

import (
	"context"
	"fmt"
	"slices"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestKnowledgeQueryUsesOnlyUserReports(t *testing.T) {
	query := ResolveKnowledgeQuery([]dto.Message{
		{Role: "user", Content: "第三方TTS客户端怎么接入 ElevenLabs 语音模型？"},
		{Role: "assistant", Content: "你使用OpenAI接口，自己的克隆已经完成并有合成权限。"},
		{Role: "user", Content: "如果支持，具体怎么操作或配置？"},
	})
	assert.Equal(t, "third_party", query.Surface)
	assert.Equal(t, "voice_client", query.Task)
	assert.Empty(t, query.Protocol)
	assert.Empty(t, query.VoiceOrigin)
	assert.Empty(t, query.CustomizationGoal)
	assert.Contains(t, query.Text, "第三方TTS客户端")
	assert.NotContains(t, query.Text, "已经完成")
}

func TestKnowledgeQueryCorrectionsAndTopicBoundaries(t *testing.T) {
	for _, test := range []struct {
		name, initial, latest, protocol, goal, task string
	}{
		{"protocol_correction", "客户端用OpenAI兼容TTS", "不是OpenAI，是ElevenLabs兼容接口", "elevenlabs", "", "voice_client"},
		{"protocol_retracted", "客户端用OpenAI兼容TTS", "不是OpenAI，我不知道协议", "", "", "voice_client"},
		{"protocol_indirect_negation", "客户端用OpenAI兼容TTS", "不是用OpenAI兼容接口", "", "", "voice_client"},
		{"protocol_alternatives", "客户端用OpenAI兼容TTS", "该选OpenAI还是ElevenLabs兼容接口？", "", "", "voice_client"},
		{"goal_correction", "我要克隆自己的声音", "不是克隆，只是调语速", "", "adjust", "voice_adjust"},
		{"adjust_to_clone", "我要调语速", "不是调语速，我要克隆自己的声音。", "", "clone", "voice_clone"},
		{"clone_to_selection", "我要克隆自己的声音", "不是我的克隆，我要从站内公开克隆列表选择现成音色。", "", "select", "voice_library"},
		{"native_protocol_change", "我用OpenAI兼容TTS客户端", "客户端换成ElevenLabs 原生 API，自己的克隆音色怎么填？", "elevenlabs", "clone", "voice_client"},
		{"refund_topic", "第三方客户端用OpenAI TTS", "如果可以退款，多久到账？", "", "", ""},
		{"new_topic", "怎么克隆自己的声音？", "Gmail能注册吗？", "", "", ""},
		{"model_is_not_protocol", "第三方TTS客户端", "我用的是OpenAI语音模型，怎么配置？", "", "", "voice_client"},
	} {
		t.Run(test.name, func(t *testing.T) {
			query := ResolveKnowledgeQuery([]dto.Message{{Role: "user", Content: test.initial}, {Role: "user", Content: test.latest}})
			assert.Equal(t, test.protocol, query.Protocol)
			assert.Equal(t, test.goal, query.CustomizationGoal)
			assert.Equal(t, test.task, query.Task)
			if test.task == "" {
				assert.Equal(t, test.latest, query.Text)
				assert.Empty(t, query.Surface)
			}
		})
	}
}

func TestKnowledgeTaskChangeInvalidatesDependentHints(t *testing.T) {
	query := ResolveKnowledgeQuery([]dto.Message{{Role: "user", Content: "第三方客户端用OpenAI兼容TTS"}, {Role: "user", Content: "我要克隆自己的声音"}})
	assert.Equal(t, "voice_clone", query.Task)
	assert.Equal(t, "own_clone", query.VoiceOrigin)
	assert.Empty(t, query.Surface)
	assert.Empty(t, query.Protocol)
	query = ResolveKnowledgeQuery([]dto.Message{{Role: "user", Content: "自己的克隆音色"}, {Role: "user", Content: "不是我的克隆，是站内公开克隆音色"}})
	assert.Equal(t, "site_public_clone", query.VoiceOrigin)
}

func reviewedScopedKnowledge(t *testing.T, entry assistant_setting.KnowledgeEntry) string {
	t.Helper()
	entry.ID, entry.Revision, entry.ReviewedAt = "voice-procedure", 1, "2026-11-11T00:00:00Z"
	entry.ReviewedHash = assistant_setting.KnowledgeReviewHash(entry)
	data, err := common.Marshal([]assistant_setting.KnowledgeEntry{entry})
	require.NoError(t, err)
	_, err = assistant_setting.ParseKnowledgeEntries(string(data))
	require.NoError(t, err)
	return string(data)
}

func TestKnowledgeScopePreventsCrossProtocolProcedure(t *testing.T) {
	entry := assistant_setting.KnowledgeEntry{
		Title: "第三方TTS客户端配置", Content: "仅OpenAI兼容TTS使用此合成流程，不要套用其他协议。", Keywords: []string{"客户端配置"}, Kind: "procedure",
		Scope:    &assistant_setting.KnowledgeScope{Surfaces: []string{"third_party"}, Tasks: []string{"voice_client"}, Protocols: []string{"openai_tts"}},
		Requires: []string{"client_protocol"},
	}
	raw := reviewedScopedKnowledge(t, entry)
	unknown := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "第三方TTS客户端配置怎么填？"}})
	assert.Empty(t, unknown.Sources)
	assert.Equal(t, ClientProtocolClarificationMessage, unknown.Clarification)
	wrong := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "ElevenLabs兼容接口的客户端配置怎么填？"}})
	assert.Empty(t, wrong.Sources)
	known := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "OpenAI兼容TTS客户端配置怎么填？"}})
	require.Len(t, known.Sources, 1)
	assert.Contains(t, string(known.ContextJSON), "openai_tts")
	assert.Contains(t, string(known.ContextJSON), "不要套用其他协议")
	assert.Empty(t, known.Clarification)
}

func TestCrossClientAnswerExplainsSharedStepsWithoutProtocol(t *testing.T) {
	raw := reviewedScopedKnowledge(t, assistant_setting.KnowledgeEntry{
		Title: "音色克隆完了怎么用", Content: "网页在音色工坊试听；酒馆这类客户端选 OpenAI 兼容的 TTS 服务商，Voice 填 my-clone 或自己的克隆音色 ID，不要填官方音色 ID。", Kind: "answer", Keywords: []string{"克隆完了怎么用"},
		Scope: &assistant_setting.KnowledgeScope{Surfaces: []string{"site", "third_party"}, Tasks: []string{"voice_clone", "voice_client"}},
	})
	selection := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "我在酒馆里怎么用自己的克隆音色"}})
	require.Len(t, selection.Sources, 1)
	assert.Empty(t, selection.Clarification)
	assert.Empty(t, selection.SetupProtocol, "an answer that covers several clients is not protocol configuration")
	assert.Contains(t, string(selection.ContextJSON), "音色工坊")
}

func reviewedCatalog(t *testing.T, entries ...assistant_setting.KnowledgeEntry) string {
	t.Helper()
	for index := range entries {
		entries[index].ID = fmt.Sprintf("kb-test-%d", index)
		entries[index].Revision = 1
		entries[index].ReviewedAt = "2026-11-16T00:00:00Z"
		entries[index].ReviewedHash = assistant_setting.KnowledgeReviewHash(entries[index])
	}
	data, err := common.Marshal(entries)
	require.NoError(t, err)
	_, err = assistant_setting.ParseKnowledgeEntries(string(data))
	require.NoError(t, err)
	return string(data)
}

func TestOpenSourceChatClientsCountAsThirdPartyVoiceClients(t *testing.T) {
	// "酒馆" is what users call open-source chat clients in general; naming any
	// of them must route to the same client-guidance knowledge as SillyTavern.
	for _, question := range []string{
		"Chatbox 里怎么用我克隆的音色？",
		"Open WebUI 的 TTS 怎么填？",
		"Cherry Studio 语音功能里 Voice 填什么？",
		"LobeChat 怎么接自己的克隆音色",
		"我在 NextChat 里想用克隆音色",
	} {
		t.Run(question, func(t *testing.T) {
			query := ResolveKnowledgeQuery([]dto.Message{{Role: "user", Content: question}})
			assert.Equal(t, "third_party", query.Surface, question)
			assert.Equal(t, "voice_client", query.Task, question)
		})
	}
}

func TestVaguePriceFollowupKeepsTheVoiceTopic(t *testing.T) {
	raw := reviewedCatalog(t,
		assistant_setting.KnowledgeEntry{
			Title: "音色克隆完了怎么用？网页和酒馆分别怎么填", Kind: "answer",
			Content: "网页在音色工坊试听；酒馆这类客户端选 OpenAI 兼容的 TTS，Voice 填 my-clone 或自己的克隆编号。",
			Scope:   &assistant_setting.KnowledgeScope{Surfaces: []string{"site", "third_party"}, Tasks: []string{"voice_clone", "voice_client"}},
		},
		assistant_setting.KnowledgeEntry{
			Title: "语音模型怎么选？一次能读多少字？", Kind: "answer",
			Content:  "半价档 eleven-flash-v2.5 和 eleven-turbo-v2.5 单次最多 4 万字符；标准档 eleven-v4 更自然。",
			Keywords: []string{"语音模型", "模型怎么选", "音色"},
		},
	)
	messages := []dto.Message{
		{Role: "user", Content: "音色克隆完了怎么使用"},
		{Role: "assistant", Content: "你是在网页上试听，还是在酒馆这类客户端里用？"},
		{Role: "user", Content: "查一下对应模型"},
		{Role: "assistant", Content: "你想查哪个模型的调用示例？"},
		{Role: "user", Content: "哪个更便宜"},
	}
	query := ResolveKnowledgeQuery(messages)
	assert.Contains(t, query.Text, "音色克隆完了怎么使用", "a vague follow-up must keep the earlier topic")
	selection := SelectKnowledge(raw, messages)
	require.NotEmpty(t, selection.Sources)
	assert.Equal(t, "kb-test-0", selection.Sources[0].ID, "the clone-usage answer still ranks first")
	assert.True(t, slices.ContainsFunc(selection.Sources, func(source KnowledgeSource) bool { return source.ID == "kb-test-1" }),
		"the voice model entry must be reachable from the price follow-up: %v", selection.Sources)
}

func TestKnowledgeCustomSupportAndProcedureAreDifferentQuestions(t *testing.T) {
	raw := reviewedScopedKnowledge(t, assistant_setting.KnowledgeEntry{
		Title: "怎么自定义音色", Content: "自定义可以调整参数、克隆自己的声音或选择现成音色。", Kind: "answer", Keywords: []string{"自定义音色"},
	})
	support := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "支持自定义音色吗？"}})
	require.Len(t, support.Sources, 1, "known general information may be answered without inventing a goal")
	assert.Empty(t, support.Clarification)
	for _, question := range []string{"如果支持，具体怎么操作？", "第二个"} {
		followup := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "支持自定义音色吗？"}, {Role: "assistant", Content: "我猜你要克隆自己的声音。"}, {Role: "user", Content: question}})
		assert.Empty(t, followup.Sources)
		assert.Equal(t, CustomizationClarificationMessage, followup.Clarification)
	}
}

func TestKnowledgeQuestionThatIsTheEntryTitleIsAnsweredNotClarified(t *testing.T) {
	entry := assistant_setting.KnowledgeEntry{
		Title:   "怎么自定义音色？一定要上传自己的录音吗？",
		Content: "调整已有音色不必克隆；想用自己的声音再到音色工坊克隆自己有权使用的录音。",
		Kind:    "answer", Keywords: []string{"自定义音色", "自己的声音"},
		Scope: &assistant_setting.KnowledgeScope{Surfaces: []string{"site", "third_party"}},
	}
	raw := reviewedScopedKnowledge(t, entry)

	exact := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "怎么自定义音色？一定要上传自己的录音吗？"}})
	require.Len(t, exact.Sources, 1, "an entry titled after the question must answer it")
	assert.Empty(t, exact.Clarification)

	// A live user asked 「自定义音色怎么用？」 and got the branch clarification,
	// then picked 选择私有 and hit an error. The entry is about that exact topic,
	// so it must answer instead of asking which branch is meant.
	for _, question := range []string{"自定义音色怎么用？", "自定义音色如何使用", "自定义音色怎么操作"} {
		answer := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: question}})
		require.Len(t, answer.Sources, 1, question)
		assert.Empty(t, answer.Clarification, question)
	}

	// A follow-up that does not name the goal still gets the clarification.
	followup := SelectKnowledge(raw, []dto.Message{
		{Role: "user", Content: "支持自定义音色吗？"},
		{Role: "assistant", Content: "支持。"},
		{Role: "user", Content: "如果支持，具体怎么操作？"},
	})
	assert.Empty(t, followup.Sources)
	assert.Equal(t, CustomizationClarificationMessage, followup.Clarification)
}

func TestClientConfigurationNeedsEvidenceForSelectedProtocol(t *testing.T) {
	entry := assistant_setting.KnowledgeEntry{Title: "第三方TTS客户端配置", Content: "本站支持选音色和自己的克隆，但参数随客户端协议不同。", Keywords: []string{"客户端配置"}, Kind: "conditions", Requires: []string{"client_protocol"}, Scope: &assistant_setting.KnowledgeScope{Surfaces: []string{"third_party"}, Tasks: []string{"voice_client"}}}
	raw := reviewedScopedKnowledge(t, entry)
	selection := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "客户端换成ElevenLabs 原生 API，自己的克隆音色怎么填？"}})
	assert.Empty(t, selection.Sources, "general knowledge cannot unlock an unsupported protocol recipe")
	assert.Equal(t, ClientSetupUnavailableMessage, selection.Clarification)
	english := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "ElevenLabs native API: what Voice ID and API key go in the setup for my own clone?"}})
	assert.Equal(t, ClientSetupUnavailableMessage, english.Clarification)
	entry.Kind = "procedure"
	entry.Scope.Protocols = []string{"openai_tts"}
	raw = reviewedScopedKnowledge(t, entry)
	known := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "OpenAI-compatible TTS客户端配置怎么填？"}})
	require.Len(t, known.Sources, 1)
	assert.Empty(t, known.Clarification)
}

func TestVoiceEntryQuestionGetsKnownRouteBeforeClarifyingClient(t *testing.T) {
	raw := reviewedScopedKnowledge(t, assistant_setting.KnowledgeEntry{Title: "自定义音色", Content: "本站音色工坊提供选音色、调参和克隆入口。", SourceURL: "/voice-studio", Kind: "answer", Keywords: []string{"自定义音色"}})
	selection := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "我没找到自定义音色的入口，在哪里？"}})
	assert.Equal(t, VoiceEntryClarificationMessage, selection.Clarification)
	assert.Contains(t, selection.Clarification, "/voice-studio")
}

func TestGeneralVoiceFactsDoNotUnlockUnknownClientProtocol(t *testing.T) {
	entry := assistant_setting.KnowledgeEntry{ID: "overview", Title: "自己的克隆客户端配置", Content: "本站支持自己的克隆，但具体配置取决于协议。", Revision: 1, Kind: "answer", ReviewedAt: "2026-11-11T00:00:00Z", Keywords: []string{"客户端配置"}}
	entry.ReviewedHash = assistant_setting.KnowledgeReviewHash(entry)
	raw, err := common.Marshal([]assistant_setting.KnowledgeEntry{entry})
	require.NoError(t, err)
	selection := SelectKnowledge(string(raw), []dto.Message{{Role: "user", Content: "自己的克隆接第三方客户端，配置怎么填？"}})
	assert.Empty(t, selection.Sources)
	assert.Equal(t, ClientProtocolClarificationMessage, selection.Clarification)
}

func TestClientClarificationAnswersKeepTheUserConfigurationRequest(t *testing.T) {
	entry := assistant_setting.KnowledgeEntry{Title: "第三方TTS客户端配置", Content: "此OpenAI兼容配置仅适用于自己的克隆。", Kind: "procedure", Keywords: []string{"客户端配置", "自己的克隆"}, Requires: []string{"client_protocol"}, Scope: &assistant_setting.KnowledgeScope{Surfaces: []string{"third_party"}, Tasks: []string{"voice_client"}, Protocols: []string{"openai_tts"}, VoiceOrigins: []string{"own_clone"}}}
	raw := reviewedScopedKnowledge(t, entry)
	messages := []dto.Message{{Role: "user", Content: "第三方TTS客户端配置怎么填？"}}
	assert.Equal(t, ClientProtocolClarificationMessage, SelectKnowledge(raw, messages).Clarification)
	messages = append(messages, dto.Message{Role: "assistant", Content: ClientProtocolClarificationMessage}, dto.Message{Role: "user", Content: "OpenAI-compatible TTS"})
	assert.Equal(t, VoiceOriginClarificationMessage, SelectKnowledge(raw, messages).Clarification)
	messages = append(messages, dto.Message{Role: "assistant", Content: VoiceOriginClarificationMessage}, dto.Message{Role: "user", Content: "我用自己的克隆音色"})
	query := ResolveKnowledgeQuery(messages)
	assert.Equal(t, "voice_client", query.Task)
	assert.Equal(t, "openai_tts", query.Protocol)
	assert.Equal(t, "own_clone", query.VoiceOrigin)
	assert.Contains(t, query.Text, "客户端配置怎么填")
	selected := SelectKnowledge(raw, messages)
	require.Len(t, selected.Sources, 1)
	assert.Empty(t, selected.Clarification)
}

type noKnowledgeModelCall struct{ calls int }

func (client *noKnowledgeModelCall) Complete(context.Context, *dto.GeneralOpenAIRequest, func(ModelDelta) error) (ModelResult, error) {
	client.calls++
	return ModelResult{Content: "unexpected model reply"}, nil
}

func TestKnowledgeMissingPrerequisiteClarifiesWithoutModelOrActions(t *testing.T) {
	raw := reviewedScopedKnowledge(t, assistant_setting.KnowledgeEntry{
		Title: "第三方TTS客户端配置", Content: "请确认客户端协议后按对应流程设置。", Keywords: []string{"客户端配置"}, Kind: "procedure", Requires: []string{"client_protocol"},
	})
	cfg := assistant_setting.GetSetting().Normalized()
	cfg.KnowledgeEnabled, cfg.KnowledgeEntries = true, raw
	client := &noKnowledgeModelCall{}
	var events []Event
	runner := Runner{Cfg: cfg, Client: client, Emit: func(event Event) error { events = append(events, event); return nil }}
	err := runner.Run(context.Background(), []ChatMessage{{Role: "user", Content: "第三方TTS客户端配置怎么填？"}})
	require.NoError(t, err)
	assert.Zero(t, client.calls)
	require.Len(t, events, 3)
	assert.Equal(t, EventSources, events[0].Type)
	assert.Equal(t, EventDelta, events[1].Type)
	assert.Equal(t, ClientProtocolClarificationMessage, events[1].Data.(map[string]string)["message_key"])
	assert.Equal(t, EventDone, events[2].Type)
}

func TestLiveVoiceVerificationCannotBorrowBalanceEvidence(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		cfg := assistant_setting.GetSetting().Normalized()
		cfg.KnowledgeEnabled = enabled
		client := &noKnowledgeModelCall{}
		var events []Event
		runner := Runner{Cfg: cfg, Client: client, Emit: func(event Event) error { events = append(events, event); return nil }}
		require.NoError(t, runner.Run(context.Background(), []ChatMessage{{Role: "user", Content: "我的克隆完成并取得社区授权了吗？"}}))
		assert.Zero(t, client.calls, "no unrelated read or model answer can verify voice state")
		for _, event := range events {
			assert.NotEqual(t, EventTool, event.Type)
			assert.NotEqual(t, EventConfirmation, event.Type)
			if event.Type == EventDelta {
				assert.Equal(t, VoiceVerificationUnavailableMessage, event.Data.(map[string]string)["message_key"])
			}
		}
	}
	assert.False(t, voiceVerificationRequested([]dto.Message{{Role: "user", Content: "克隆完成后，怎么接入客户端？"}}))
	assert.False(t, voiceVerificationRequested([]dto.Message{{Role: "user", Content: "能帮我检查语音客户端配置吗？"}}), "configuration guidance is not a live state query")
}

// A Chinese question must never be answered with an English fallback: clients
// that show `text` verbatim (Operit, canvas tools) used to look broken.
func TestClarificationFollowsTheQuestionLanguage(t *testing.T) {
	cases := map[string]struct{ english, chinese string }{
		CustomizationClarificationMessage:   {CustomizationClarificationMessage, customizationClarificationChinese},
		ClientProtocolClarificationMessage:  {ClientProtocolClarificationMessage, clientProtocolClarificationChinese},
		VoiceOriginClarificationMessage:     {VoiceOriginClarificationMessage, voiceOriginClarificationChinese},
		VoiceVerificationUnavailableMessage: {VoiceVerificationUnavailableMessage, voiceVerificationUnavailableChinese},
		ClientSetupUnavailableMessage:       {ClientSetupUnavailableMessage, clientSetupUnavailableChinese},
		VoiceEntryClarificationMessage:      {VoiceEntryClarificationMessage, voiceEntryClarificationChinese},
	}
	for message, wording := range cases {
		assert.Equal(t, wording.chinese, localizeClarification(message, "自定义音色怎么用？"), message)
		assert.Equal(t, wording.english, localizeClarification(message, "how do I use a custom voice?"), message)
	}
	// An unrecognised sentence is returned untouched, never blanked.
	assert.Equal(t, "already custom", localizeClarification("already custom", "中文"))
}
