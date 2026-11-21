package assistant

import (
	"slices"
	"strings"
	"unicode"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
)

const (
	CustomizationClarificationMessage   = "What would you like to customize: adjust speech settings, clone your own voice, or choose an existing voice?"
	ClientProtocolClarificationMessage  = "Which TTS client and protocol are you using: OpenAI-compatible TTS or an ElevenLabs-compatible interface? The settings differ."
	VoiceOriginClarificationMessage     = "Which voice do you mean: your own clone, a public clone on this site, an external community voice, or a preset? Visibility and previews do not verify synthesis access."
	VoiceVerificationUnavailableMessage = "I can explain the voice rules, but I cannot verify a specific clone's current completion or synthesis permission. Check its status in Voice Studio or ask support; do not send API keys or recordings."
	ClientSetupUnavailableMessage       = "I do not have verified setup steps for this client protocol on this site. Tell support the client name and selected protocol. Do not copy another protocol's settings or send API keys."
	VoiceEntryClarificationMessage      = "On this site, open Voice Studio at /voice-studio. If you mean a third-party client's voice settings, tell me the client name and the page you are on."
)

// Chinese wording for the messages above. A Chinese question must never be
// answered in English: users think the assistant is broken and cannot tell
// which branch to pick, so the clarification is reworded per question.
var (
	customizationClarificationChinese   = "你想自定义哪一块：调整朗读参数（语速、情绪之类），克隆自己的声音，还是从现成音色里挑一个？"
	clientProtocolClarificationChinese  = "你用的是哪种客户端协议：OpenAI 兼容的 TTS 接口，还是 ElevenLabs 兼容的接口？两种填法不一样。"
	voiceOriginClarificationChinese     = "你说的是哪个音色：你自己克隆的、本站别人公开的、外面社区的，还是官方预置的？能看见、能试听都不代表有合成权限。"
	voiceVerificationUnavailableChinese = "音色规则我可以讲清楚，但某个克隆现在做完没有、有没有合成权限，我这边查不到准信。打开音色工坊（/voice-studio）看它的状态，或者联系站长；别把 API 密钥或录音发给我。"
	clientSetupUnavailableChinese       = "你说的这个客户端协议，本站没有核实过填法，我不能凭猜给你步骤。把客户端名字和选的协议告诉站长；别照抄另一种协议的设置，也别把 API 密钥发出来。"
	voiceEntryClarificationChinese      = "本站的音色都在「音色工坊」页面（/voice-studio）。你说的如果是别的客户端里的音色设置，告诉我客户端名字和你现在停在哪个页面。"
)

// clarificationText picks the wording that matches the language the user typed
// in. Han characters in the question mean a Chinese reply.
func clarificationText(question string, english string, chinese string) string {
	if strings.ContainsFunc(question, func(r rune) bool { return unicode.Is(unicode.Han, r) }) {
		return chinese
	}
	return english
}

// localizeClarification rewrites a fixed clarification into the question's
// language. The web panel also translates the message_key, but a client that
// only reads `text` (or a panel whose catalog missed the key) used to get an
// English sentence after a Chinese question and assumed the bot was broken.
func localizeClarification(message string, question string) string {
	chinese := map[string]string{
		CustomizationClarificationMessage:   customizationClarificationChinese,
		ClientProtocolClarificationMessage:  clientProtocolClarificationChinese,
		VoiceOriginClarificationMessage:     voiceOriginClarificationChinese,
		VoiceVerificationUnavailableMessage: voiceVerificationUnavailableChinese,
		ClientSetupUnavailableMessage:       clientSetupUnavailableChinese,
		VoiceEntryClarificationMessage:      voiceEntryClarificationChinese,
	}[message]
	if chinese == "" {
		return message
	}
	return clarificationText(question, message, chinese)
}

// latestUserText returns the last thing the user typed, for wording decisions.
func latestUserText(messages []dto.Message) string {
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role == "user" {
			return messages[i].StringContent()
		}
	}
	return ""
}

// KnowledgeQuery contains user-reported routing hints, never verified account
// state or authorization. Assistant text cannot fill these fields.
type KnowledgeQuery struct {
	Text              string `json:"text,omitempty"`
	Surface           string `json:"surface,omitempty"`
	Task              string `json:"task,omitempty"`
	Protocol          string `json:"protocol,omitempty"`
	VoiceOrigin       string `json:"voice_origin,omitempty"`
	CustomizationGoal string `json:"customization_goal,omitempty"`
}

// ResolveKnowledgeQuery keeps only a bounded, continuous user topic. Explicit
// corrections win, and substantive unrelated questions discard old hints.
func ResolveKnowledgeQuery(messages []dto.Message) KnowledgeQuery {
	var questions []string
	for i := len(messages) - 1; i >= 0 && len(questions) < 4; i-- {
		if messages[i].Role == "user" {
			questions = append(questions, truncateRunes(Sanitize(messages[i].StringContent()), 1000))
		}
	}
	slices.Reverse(questions)
	var query KnowledgeQuery
	for _, question := range questions {
		text := strings.ToLower(question)
		previousTask := query.Task
		explicitSurface := false
		voice := containsKnowledgePhrase(text, "音色", "声音", "语音", "克隆", "tts", "voice", "speech", "clone")
		followup := knowledgeFollowup(question) || vagueFollowup(question) || strings.Trim(text, " 。？！?!") == "第二个" || strings.Trim(text, " 。？！?!") == "第二种"
		protocolContinuation := query.Task != "" && containsKnowledgePhrase(text, "协议", "接口", "openai", "elevenlabs")
		hintReply := previousTask == "voice_client" && len([]rune(text)) <= 80 &&
			!containsKnowledgePhrase(text, "?", "？", "吗", "怎么", "如何", "什么", "how ", "why ", "退款", "价格", "费用", "注册", "商用", "授权", "我要克隆", "想克隆", "上传录音", "克隆自己的", "create a clone", "clone my") &&
			(protocolContinuation || positiveKnowledgePhrase(text, "自己的克隆", "我的克隆", "my-clone", "own clone", "站内公开", "本站公开", "社区音色", "预设音色"))
		if !voice && !followup && !protocolContinuation {
			query = KnowledgeQuery{Text: question}
			continue
		}
		if (followup || hintReply) && query.Text != "" {
			// Keep the original user topic rather than the assistant's reply or
			// an invented standalone rewrite. The added question stays bounded.
			query.Text = truncateRunes(query.Text+" "+question, 2000)
		} else {
			query.Text = question
		}
		if positiveKnowledgePhrase(text, "官方账号", "官方账户", "official account") {
			query.Surface = "official_account"
			explicitSurface = true
		} else if positiveKnowledgePhrase(text, "第三方", "客户端", "酒馆", "sillytavern", "third-party", "client", "chatbox", "open webui", "openwebui", "cherry studio", "cherrystudio", "lobechat", "lobe chat", "nextchat", "librechat", "operit") {
			query.Surface = "third_party"
			explicitSurface = true
		} else if positiveKnowledgePhrase(text, "本站", "站内", "工坊", "站点里", "on this site") {
			query.Surface = "site"
			explicitSurface = true
		}
		openAI := positiveKnowledgePhrase(text, "openai兼容", "openai 兼容", "openai-compatible", "openai compatible", "/v1/audio/speech", "openai tts protocol")
		elevenLabs := positiveKnowledgePhrase(text, "elevenlabs兼容", "elevenlabs 兼容", "elevenlabs接口", "elevenlabs 接口", "elevenlabs原生api", "elevenlabs 原生 api", "elevenlabs-compatible", "elevenlabs protocol", "elevenlabs native api")
		if containsKnowledgePhrase(text, "不知道协议", "不清楚协议", "协议未知", "unknown protocol") ||
			(containsKnowledgePhrase(text, "openai") && containsKnowledgePhrase(text, "elevenlabs") && containsKnowledgePhrase(text, "还是", "或者", " or ")) ||
			(openAI && elevenLabs) ||
			(containsKnowledgePhrase(text, "openai") && !openAI && !elevenLabs) ||
			(containsKnowledgePhrase(text, "elevenlabs") && containsKnowledgePhrase(text, "换成", "改用", "改成", "switch", "changed") && !elevenLabs && !openAI) ||
			(containsKnowledgePhrase(text, "elevenlabs兼容", "elevenlabs接口", "elevenlabs-compatible") && !elevenLabs && !openAI) {
			query.Protocol = ""
		} else if openAI {
			query.Protocol = "openai_tts"
		} else if elevenLabs {
			// Merely naming an ElevenLabs model does not identify the client API.
			query.Protocol = "elevenlabs"
		}
		if containsKnowledgePhrase(text, "不是我的克隆", "不是自己的克隆", "not my clone") {
			query.VoiceOrigin = ""
		}
		if positiveKnowledgePhrase(text, "私有音色", "自己的克隆", "我的克隆", "克隆自己的", "克隆我自己的", "own clone", "my clone", "my-clone") {
			query.VoiceOrigin = "own_clone"
		} else if positiveKnowledgePhrase(text, "站内公开", "本站公开", "public clone") {
			query.VoiceOrigin = "site_public_clone"
		} else if positiveKnowledgePhrase(text, "社区", "共享库", "community", "shared voice") {
			query.VoiceOrigin = "external_shared"
		} else if positiveKnowledgePhrase(text, "预设", "preset") {
			query.VoiceOrigin = "preset"
		}
		if positiveKnowledgePhrase(text, "operit") &&
			!containsKnowledgePhrase(text, "克隆", "clone", "录音", "上传") {
			// Operit's voice provider is OpenAI-compatible and its official
			// setup uses preset voices. Answer directly instead of asking for
			// a protocol/origin the user cannot know.
			query.Protocol = "openai_tts"
			if query.VoiceOrigin == "" {
				query.VoiceOrigin = "preset"
			}
		}
		if containsKnowledgePhrase(text, "不是克隆", "不想克隆", "不要克隆", "not cloning") {
			query.CustomizationGoal = ""
			if query.Task == "voice_clone" {
				query.Task = ""
			}
		}
		if positiveKnowledgePhrase(text, "选择现成", "选择已有", "选现成", "用已有", "选择一个", "选用", "select existing", "choose existing") {
			query.CustomizationGoal = "select"
			query.Task = "voice_library"
		} else if positiveKnowledgePhrase(text, "调语速", "调整语速", "语速", "音高", "音量", "调参", "speech settings", "speed", "pitch") {
			query.CustomizationGoal = "adjust"
			query.Task = "voice_adjust"
		} else if positiveKnowledgePhrase(text, "克隆", "录自己的", "上传录音", "clone", "cloning") {
			query.CustomizationGoal = "clone"
			query.Task = "voice_clone"
		} else if positiveKnowledgePhrase(text, "现成", "已有音色", "预设", "社区", "existing voice", "preset", "community") {
			query.CustomizationGoal = "select"
			query.Task = "voice_library"
		}
		if positiveKnowledgePhrase(text, "客户端", "第三方", "接入", "酒馆", "sillytavern", "client", "integrat", "chatbox", "open webui", "openwebui", "cherry studio", "cherrystudio", "lobechat", "lobe chat", "nextchat", "librechat", "operit") {
			query.Task = "voice_client"
		} else if query.Task == "" && positiveKnowledgePhrase(text, "找不到", "没找到", "入口", "失败", "处理中", "not found", "processing", "failed") {
			query.Task = "voice_troubleshoot"
		}
		if (openAI || elevenLabs) && query.Surface != "site" && clientSetupQuestion(text) {
			query.Task = "voice_client"
		}
		if hintReply {
			query.Task = "voice_client"
		}
		if previousTask == "voice_client" && query.Task != previousTask && query.Task != "" {
			if !explicitSurface {
				query.Surface = ""
			}
			if !openAI && !elevenLabs {
				query.Protocol = ""
			}
		}
		if containsKnowledgePhrase(text, "换了客户端", "换个客户端", "different client", "another client") && !openAI && !elevenLabs {
			query.Protocol = ""
		}
	}
	return query
}

func clientSetupQuestion(text string) bool {
	return containsKnowledgePhrase(text, "配置", "怎么填", "如何接", "怎么接", "怎样接", "连接", "设置", "填写", "参数", "操作", "怎么用", "how ", "endpoint", "voice id", "api key", "config", "setup", "setting", "connect", "steps", "fields")
}

func containsKnowledgePhrase(text string, phrases ...string) bool {
	for _, phrase := range phrases {
		if strings.Contains(text, phrase) {
			return true
		}
	}
	return false
}

// Conservative local negation handling is deliberately not a language model:
// unrecognized wording remains unknown and cannot prove a protocol or action.
func positiveKnowledgePhrase(text string, phrases ...string) bool {
	for _, phrase := range phrases {
		for offset := 0; offset < len(text); {
			index := strings.Index(text[offset:], phrase)
			if index < 0 {
				break
			}
			index += offset
			prefix := []rune(text[:index])
			prefix = prefix[max(0, len(prefix)-8):]
			before := strings.TrimSpace(string(prefix))
			for _, modifier := range []string{"使用", "通过", "采用", "我的", "自己的", "调整", "调", "想", "要", "用", "走"} {
				before = strings.TrimSpace(strings.TrimSuffix(before, modifier))
			}
			negated := false
			for _, word := range []string{"不是", "不想", "不要", "不用", "不支持", "并非", "not ", "no ", "don't "} {
				if strings.HasSuffix(before, strings.TrimSpace(word)) {
					negated = true
				}
			}
			if !negated {
				return true
			}
			offset = index + len(phrase)
		}
	}
	return false
}

// There is no tool for verifying a specific voice's live processing state or
// synthesis entitlement. A balance result must never stand in for that proof.
func voiceVerificationRequested(messages []dto.Message) bool {
	query := ResolveKnowledgeQuery(messages)
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role != "user" {
			continue
		}
		text := strings.ToLower(messages[i].StringContent())
		voice := query.VoiceOrigin != "" || containsKnowledgePhrase(text, "克隆", "音色", "语音", "voice", "clone")
		return voice && containsKnowledgePhrase(text, "完成了吗", "完成了没", "完成没有", "查一下克隆", "查询克隆", "查我的克隆", "当前克隆状态", "检查克隆状态", "检查音色权限", "授权了吗", "合成权限吗", "合成权限了吗", "现在能合成了吗", "my clone ready", "is my clone", "check my clone", "verify my voice")
	}
	return false
}

// KnowledgeEntryApplicable excludes explicit mismatches before ranking. An
// unknown hint is not an authorization grant; required hints are checked next.
func KnowledgeEntryApplicable(entry assistant_setting.KnowledgeEntry, query KnowledgeQuery) bool {
	if entry.Scope == nil {
		return true
	}
	for _, dimension := range []struct {
		allowed []string
		actual  string
	}{
		{entry.Scope.Surfaces, query.Surface}, {entry.Scope.Tasks, query.Task},
		{entry.Scope.Protocols, query.Protocol}, {entry.Scope.VoiceOrigins, query.VoiceOrigin},
	} {
		if dimension.actual != "" && len(dimension.allowed) > 0 && !slices.Contains(dimension.allowed, dimension.actual) {
			return false
		}
	}
	return true
}

func knowledgeMissingRequirement(entry assistant_setting.KnowledgeEntry, query KnowledgeQuery) string {
	for _, requirement := range entry.Requires {
		switch requirement {
		case "customization_goal":
			if query.CustomizationGoal == "" {
				return CustomizationClarificationMessage
			}
		case "client_protocol":
			if query.Protocol == "" {
				return ClientProtocolClarificationMessage
			}
		case "voice_origin":
			if query.VoiceOrigin == "" {
				return VoiceOriginClarificationMessage
			}
		}
	}
	// A restricted procedure must not become unconditional because its author
	// omitted the matching requires checkbox.
	if entry.Kind == "procedure" && entry.Scope != nil {
		if len(entry.Scope.Protocols) > 0 && query.Protocol == "" {
			return ClientProtocolClarificationMessage
		}
		if len(entry.Scope.VoiceOrigins) > 0 && query.VoiceOrigin == "" {
			return VoiceOriginClarificationMessage
		}
	}
	return ""
}
