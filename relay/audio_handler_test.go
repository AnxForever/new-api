package relay

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	relayconstant "github.com/QuantumNous/new-api/relay/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestAudioHelperDoesNotReplayAnAcceptedGeneration(t *testing.T) {
	service.InitHttpClient()
	previousDB := model.DB
	model.DB = nil
	t.Cleanup(func() { model.DB = previousDB })
	for _, tc := range []struct {
		name, code, mapping string
		status              int
		brokenAudio         bool
		wantSkip            bool
	}{
		{"unknown submit outcome", "speech_result_unknown", "", 504, false, true},
		{"unknown result cannot be remapped to success", "speech_result_unknown", `{"504":"200"}`, 504, false, true},
		{"accepted audio body is truncated", "", `{"502":"200"}`, 200, true, true},
		{"pre-submit unavailability stays eligible for retry", "upstream_unavailable", "", 503, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.brokenAudio {
					w.Header().Set("Content-Type", "audio/mpeg")
					w.Header().Set("Content-Length", "100")
					w.WriteHeader(http.StatusOK)
					_, _ = io.WriteString(w, "partial")
					return
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, `{"error":{"message":"语音结果尚未确认，请不要重复生成","type":"upstream_error","code":"`+tc.code+`"}}`)
			}))
			t.Cleanup(upstream.Close)
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(`{}`))
			common.SetContextKey(c, constant.ContextKeyChannelType, constant.ChannelTypeOpenAI)
			common.SetContextKey(c, constant.ContextKeyChannelBaseUrl, upstream.URL)
			common.SetContextKey(c, constant.ContextKeyOriginalModel, "tts-1")
			c.Set("status_code_mapping", tc.mapping)
			info := &relaycommon.RelayInfo{
				RelayMode:       relayconstant.RelayModeAudioSpeech,
				RelayFormat:     types.RelayFormatOpenAI,
				RequestURLPath:  "/v1/audio/speech",
				OriginModelName: "tts-1",
				Request:         &dto.AudioRequest{Model: "tts-1", Input: "test", Voice: "alloy"},
			}
			info.SetEstimatePromptTokens(4)

			apiErr := AudioHelper(c, info)

			require.NotNil(t, apiErr)
			assert.GreaterOrEqual(t, apiErr.StatusCode, 400)
			assert.Equal(t, tc.wantSkip, types.IsSkipRetryError(apiErr))
			if tc.wantSkip {
				assert.False(t, service.ShouldRetryRelayError(c, apiErr, 3))
			}
			assert.False(t, c.Writer.Written(), "a structured failure must still be writable")
		})
	}
}

func TestAudioHelperRejectsMissingVoiceWithActionableMessage(t *testing.T) {
	require.NoError(t, i18n.Init())
	previousDB := model.DB
	model.DB = nil
	t.Cleanup(func() { model.DB = previousDB })

	for _, tc := range []struct {
		voice, language, wantField, wantList string
	}{
		{"", "zh-CN", "voice 字段不能为空", "/v1/voices?model=eleven-v4"},
		{"   ", "zh-CN", "voice 字段不能为空", "/v1/voices?model=eleven-v4"},
		{"", "en", "voice field is empty", "/v1/voices?model=eleven-v4"},
		{"", "zh-TW", "voice 欄位不能為空", "/v1/voices?model=eleven-v4"},
	} {
		t.Run(tc.language+"/voice="+tc.voice, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", strings.NewReader(`{}`))
			c.Request.Header.Set("Accept-Language", tc.language)
			info := &relaycommon.RelayInfo{
				RelayMode:      relayconstant.RelayModeAudioSpeech,
				RelayFormat:    types.RelayFormatOpenAI,
				RequestURLPath: "/v1/audio/speech",
				Request:        &dto.AudioRequest{Model: "eleven-v4", Input: "test", Voice: tc.voice},
			}

			apiErr := AudioHelper(c, info)

			require.NotNil(t, apiErr)
			assert.Equal(t, http.StatusBadRequest, apiErr.StatusCode)
			assert.True(t, types.IsSkipRetryError(apiErr))
			assert.Contains(t, apiErr.Error(), tc.wantField)
			assert.Contains(t, apiErr.Error(), tc.wantList)
		})
	}
}

func TestApplyAudioParamOverride(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
	info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{ParamOverride: map[string]any{"response_format": "mp3"}}}
	request := &dto.AudioRequest{Model: "tts-1", Input: "test", Voice: "alloy", ResponseFormat: "wav"}
	require.NoError(t, applyAudioParamOverride(c, info, request))
	assert.Equal(t, "mp3", request.ResponseFormat)
	assert.Same(t, request, info.Request)

	info.ParamOverride = map[string]any{"response_format": 123}
	require.Error(t, applyAudioParamOverride(c, info, request))

	info.ParamOverride = map[string]any{"unknown_audio_field": true}
	require.Error(t, applyAudioParamOverride(c, info, request))
}

func TestResolveOwnVoice(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.UserVoice{}))
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-old", Status: "done", CreatedAt: 100}).Error)
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-new", Status: "done", CreatedAt: 200}).Error)
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-processing", Status: "processing", CreatedAt: 300}).Error)

	caller := func(userId int) *gin.Context {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Set("id", userId)
		return c
	}

	t.Run("real voice ids pass through", func(t *testing.T) {
		for _, voice := range []string{"d66c92f7-4876-4414-a2e4-73ef383648f0", "alloy", "my-clone-2", ""} {
			got, _, apiErr := resolveOwnVoice(caller(5), "", voice)
			require.Nil(t, apiErr)
			assert.Equal(t, voice, got)
		}
	})

	t.Run("alias resolves to the caller's newest finished clone", func(t *testing.T) {
		got, _, apiErr := resolveOwnVoice(caller(5), "", " MY-CLONE ")
		require.Nil(t, apiErr)
		assert.Equal(t, "voice-new", got)
	})

	t.Run("legacy tuning preserves authorized alias resolution", func(t *testing.T) {
		got, _, apiErr := resolveOwnVoice(caller(5), "", "my-clone~s~legacy-tuning")
		require.Nil(t, apiErr)
		assert.Equal(t, "voice-new~s~legacy-tuning", got)
	})

	t.Run("legacy tuning cannot bypass private clone ownership", func(t *testing.T) {
		require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "voice-private", Status: "done", Visibility: model.VoiceVisibilityPrivate}).Error)
		_, _, apiErr := resolveOwnVoice(caller(6), "", "voice-private~s~legacy-tuning")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusForbidden, apiErr.StatusCode)
	})

	t.Run("alias rejects a caller without clones", func(t *testing.T) {
		_, _, apiErr := resolveOwnVoice(caller(6), "", "my-clone")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusBadRequest, apiErr.StatusCode)
	})
}

func TestResolveOwnVoiceOfficialClone(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.UserVoice{}))
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "site-id", UpstreamVoiceId: "upstream-2", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, Visibility: model.VoiceVisibilityPrivate}).Error)
	require.NoError(t, database.Create(&model.UserVoice{UserId: 5, VoiceId: "site-stowed", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusStowed, Visibility: model.VoiceVisibilityPublic, VoiceName: "旧"}).Error)

	caller := func(userId int) *gin.Context {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Set("id", userId)
		return c
	}

	t.Run("upstream id goes upstream, site id stays in error text", func(t *testing.T) {
		voice, display, apiErr := resolveOwnVoice(caller(5), model.OfficialCloneGroup, "site-id~s~legacy")
		require.Nil(t, apiErr)
		assert.Equal(t, "upstream-2~s~legacy", voice)
		assert.Equal(t, "site-id~s~legacy", display)
	})

	t.Run("another user cannot use the raw upstream id", func(t *testing.T) {
		_, _, apiErr := resolveOwnVoice(caller(6), model.OfficialCloneGroup, "upstream-2")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusForbidden, apiErr.StatusCode)
	})

	t.Run("wrong group and stowed clones are caller errors", func(t *testing.T) {
		_, _, apiErr := resolveOwnVoice(caller(5), "other-group", "site-id")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusBadRequest, apiErr.StatusCode)
		assert.Contains(t, apiErr.Error(), "语音-官方")

		_, _, apiErr = resolveOwnVoice(caller(6), model.OfficialCloneGroup, "site-stowed")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusBadRequest, apiErr.StatusCode)
		assert.Contains(t, apiErr.Error(), "暂时收起")
	})

	t.Run("visibility check accepts the rewritten id for the owner only", func(t *testing.T) {
		assert.Nil(t, ensureVoiceUsable(caller(5), "upstream-2"))
		apiErr := ensureVoiceUsable(caller(6), "upstream-2")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusForbidden, apiErr.StatusCode)
	})
}

// API-key authentication records the caller's id but not their role, so the
// private-clone check has to look the role up or every key holder — including
// the owner — is treated as a common user.
func TestEnsureVoiceUsableResolvesRoleBehindAnApiKey(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.User{}, &model.UserVoice{}))
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 5, VoiceId: "private-5", Visibility: "private", Status: "done",
	}).Error)
	require.NoError(t, database.Create(&model.User{
		Id: 1, Username: "owner", AffCode: "owner1", Role: common.RoleRootUser, Status: common.UserStatusEnabled,
	}).Error)
	require.NoError(t, database.Create(&model.User{
		Id: 7, Username: "plain", AffCode: "plain7", Role: common.RoleCommonUser, Status: common.UserStatusEnabled,
	}).Error)

	keyCaller := func(userId int) *gin.Context {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Set("id", userId)
		return c
	}

	assert.Nil(t, ensureVoiceUsable(keyCaller(1), "private-5"), "an admin key reaches every private clone")
	assert.Nil(t, ensureVoiceUsable(keyCaller(5), "private-5"), "the owner keeps access")
	apiErr := ensureVoiceUsable(keyCaller(7), "private-5")
	require.NotNil(t, apiErr)
	assert.Equal(t, http.StatusForbidden, apiErr.StatusCode)
}

func TestResolveCloneName(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.UserVoice{}))
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 87, VoiceId: "3a6f1d5e-73e9-46b4-8fc8-75864d5b0b72", VoiceName: "Krueger", Status: "done",
	}).Error)
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 87, VoiceId: "still-processing", VoiceName: "Half", Status: "processing",
	}).Error)
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 88, VoiceId: "someone-else", VoiceName: "Krueger", Status: "done",
	}).Error)

	caller := func(userId int) *gin.Context {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Set("id", userId)
		return c
	}

	// The whole point: a name copied out of 音色工坊 becomes the id, so the
	// request succeeds instead of returning "a voice with voice_id 'Krueger'
	// was not found".
	assert.Equal(t, "3a6f1d5e-73e9-46b4-8fc8-75864d5b0b72", resolveCloneName(caller(87), "", "Krueger"))
	assert.Equal(t, "3a6f1d5e-73e9-46b4-8fc8-75864d5b0b72", resolveCloneName(caller(87), "", "  krueger "))

	// Only finished clones of the caller are reachable.
	assert.Equal(t, "Half", resolveCloneName(caller(87), "", "Half"))
	assert.Equal(t, "Krueger", resolveCloneName(caller(89), "", "Krueger"))

	// Ids, aliases and official voice names keep their existing meaning even
	// when a clone happens to share the spelling.
	for _, voice := range []string{"3a6f1d5e-73e9-46b4-8fc8-75864d5b0b72", "my-clone", "alloy", "Sarah", ""} {
		assert.Equal(t, voice, resolveCloneName(caller(87), "", voice), voice)
	}
	assert.Equal(t, "Krueger~s~speed_0.9", resolveCloneName(caller(87), "", "Krueger~s~speed_0.9"),
		"resolveOwnVoice cuts the tuning suffix before asking, so this only proves the fallback is a no-op")
}

func TestMapOfficialVoiceAlias(t *testing.T) {
	cases := []struct {
		group string
		voice string
		want  string
	}{
		{"语音-官方", "alloy", "Sarah"},
		{"语音-官方", "ALLOY", "Sarah"},
		{"语音-官方", "ash", "Callum"},
		{"语音-官方", "ballad", "Adam"},
		{"语音-官方", "verse", "River"},
		{"语音-官方", "coral", "Alice"},
		{"语音-官方", "sage", "Matilda"},
		{"语音-官方", "shimmer", "Jessica"},
		{"语音-官方", "alloy~s~legacy", "Sarah~s~legacy"},
		{"语音-官方", "El018FmI047NtSsCfyrY", "El018FmI047NtSsCfyrY"},
		{"语音-官方", "Nina", "Nina"},
		{"语音-智能", "alloy", "alloy"},
		{"语音-第三方", "alloy", "alloy"},
		{"", "alloy", "alloy"},
	}
	for _, tc := range cases {
		assert.Equal(t, tc.want, mapOfficialVoiceAlias(tc.group, tc.voice), "%s/%s", tc.group, tc.voice)
	}
}

func TestAnnotateTransportFailureExplainsTheUpstream(t *testing.T) {
	failure := func(message string, status int) *types.NewAPIError {
		return types.WithOpenAIError(types.OpenAIError{Message: message, Type: "upstream_error"}, status)
	}

	for _, upstream := range []string{
		"upstream error: do request failed",
		"status 502: ElevenLabs request failed",
		"status 504, ElevenLabs request failed",
		"status 502: {\"title\":\"Error 502: Bad gateway\"}",
		"The read operation timed out",
	} {
		apiErr := failure(upstream, http.StatusInternalServerError)
		annotateTransportFailure(apiErr)
		live := apiErr.Error()
		assert.Contains(t, live, "不是你填错了", upstream)
		assert.Contains(t, live, "/voice-studio", upstream)
		assert.NotContains(t, live, "do request failed", upstream)
	}

	// Client mistakes keep their own explanation; only transport deaths are
	// rewritten, and only when they are server-side.
	bad := failure("upstream error: do request failed", http.StatusBadRequest)
	annotateTransportFailure(bad)
	assert.Contains(t, bad.Error(), "do request failed", "a 4xx is never a transport death")

	other := failure("speed must be between 0.5 and 2.0", http.StatusInternalServerError)
	annotateTransportFailure(other)
	assert.Contains(t, other.Error(), "speed must be between")
}

func TestAnnotateUnexplainedNeverLeavesEnglish(t *testing.T) {
	failure := func(message string, status int) *types.NewAPIError {
		return types.WithOpenAIError(types.OpenAIError{Message: message, Type: "upstream_error"}, status)
	}

	// Every English sentence seen in the production error log, with the
	// status it arrived with.
	cases := []struct {
		upstream string
		status   int
		want     string
	}{
		{"ElevenLabs HTTP 502", http.StatusBadGateway, "不是你填错了"},
		{"ElevenLabs HTTP 400", http.StatusBadRequest, "文本不要为空"},
		{"status 400: {\"error\":\"stability must be one of [0.0, 0.5, 1.0] for model eleven_v3\"}", http.StatusBadGateway, "0、0.5、1"},
		{"status 400: {\"error\":\"invalid model_id 'eleven_v4'. Use GET /v1/models?provider=elevenlabs to see available models\"}", http.StatusBadGateway, "模型名填错了"},
		{"ElevenLabs HTTP 429: The system is experiencing heavy traffic, please try again.", http.StatusTooManyRequests, "太忙了"},
		{"ElevenLabs HTTP 401", http.StatusUnauthorized, "不是你的令牌"},
		{"payload too large", http.StatusRequestEntityTooLarge, "分成几段"},
	}
	for _, tc := range cases {
		apiErr := failure(tc.upstream, tc.status)
		annotateUnexplained(nil, apiErr)
		assert.Contains(t, apiErr.Error(), tc.want, tc.upstream)
		assert.True(t, hasHan(apiErr.ToOpenAIError().Message), tc.upstream)
		assert.NotContains(t, apiErr.ToOpenAIError().Message, "ElevenLabs HTTP", tc.upstream)
	}

	// A message that already explains itself in Chinese is left alone.
	chinese := failure("官方语音这会儿太忙了（ElevenLabs HTTP 429）", http.StatusTooManyRequests)
	annotateUnexplained(nil, chinese)
	assert.Equal(t, "官方语音这会儿太忙了（ElevenLabs HTTP 429）", chinese.ToOpenAIError().Message)

	// A caller that hung up is not an upstream failure to explain: every hint
	// this pass adds is about text or settings, and none of them applies.
	canceled := types.NewErrorWithStatusCode(errors.New("the caller closed the connection before the upstream answered"), types.ErrorCodeClientCanceled, 499, types.ErrOptionWithSkipRetry())
	annotateUnexplained(nil, canceled)
	assert.Equal(t, "the caller closed the connection before the upstream answered", canceled.Error())
}

func TestAnnotateOfficialVoiceMismatchNamesTheRejectedId(t *testing.T) {
	rejected := func(message string) *types.NewAPIError {
		return types.WithOpenAIError(types.OpenAIError{Message: message, Type: "upstream_error"}, http.StatusBadRequest)
	}

	mismatch := rejected("Official route requires an official voice")
	annotateOfficialVoiceMismatch(mismatch, "El018FmI047NtSsCfyrY", "eleven-v4", "")
	text := mismatch.ErrorWithStatusCode()
	assert.Contains(t, text, "El018FmI047NtSsCfyrY")
	assert.Contains(t, text, "/v1/voices?model=eleven-v4")
	assert.Contains(t, text, "刷新一次音色列表")
	assert.NotContains(t, text, "Official route requires an official voice")
	assert.Contains(t, mismatch.ToOpenAIError().Message, "El018FmI047NtSsCfyrY")
	assert.NotContains(t, text, "搬到官方", "a voice the caller does not own has nothing to move")

	chinese := rejected("「Lulu」不是官方账号的音色，这个分组只合成官方音色。")
	annotateOfficialVoiceMismatch(chinese, "Lulu", "eleven-v4", "")
	assert.Contains(t, chinese.Error(), "Lulu")
	assert.Contains(t, chinese.Error(), "/voice-studio")
	assert.NotContains(t, chinese.Error(), "语音-第三方")

	// An id the site never had fails on the third-party route too, so the
	// advice must not send the user there.
	external := rejected("「9BQwvrYHTX4rWMBcoHBH」不是官方账号的音色（本站音色列表里也没有这个编号），这个分组只合成官方音色。")
	annotateOfficialVoiceMismatch(external, "9BQwvrYHTX4rWMBcoHBH", "eleven-v4", "")
	assert.Contains(t, external.Error(), "本站没有收录")
	assert.Contains(t, external.Error(), "Sarah")
	assert.NotContains(t, external.Error(), "换成 语音-第三方")

	// The caller's own standard-engine clone has a one-click fix, so the
	// message must name the clone and that button instead of a raw UUID.
	own := rejected("「3a6f1d5e-73e9-46b4-8fc8-75864d5b0b72」不是官方账号的音色，这个分组只合成官方音色。")
	annotateOfficialVoiceMismatch(own, "3a6f1d5e-73e9-46b4-8fc8-75864d5b0b72", "eleven-flash-v2.5", "Krueger")
	ownText := own.Error()
	assert.Contains(t, ownText, "Krueger")
	assert.NotContains(t, ownText, "3a6f1d5e", "the UUID is unfindable in the voice list")
	assert.Contains(t, ownText, "搬到官方")
	assert.Contains(t, ownText, "/voice-studio")
	assert.NotContains(t, ownText, "语音-第三方")

	// A model the client actually sends keeps its dot; the advice URL used to
	// name a model that does not exist.
	dotted := rejected("「Sarah」不是官方账号的音色，这个分组只合成官方音色。")
	annotateOfficialVoiceMismatch(dotted, "Sarah", "eleven-flash-v2.5", "")
	assert.Contains(t, dotted.Error(), "model=eleven-flash-v2.5")

	// Clone names are user-written and must not reshape the sentence.
	hostile := rejected("「x」不是官方账号的音色，这个分组只合成官方音色。")
	annotateOfficialVoiceMismatch(hostile, "uuid", "eleven-v4", "bad\"name\n<script>")
	assert.Contains(t, hostile.Error(), "badname")
	assert.NotContains(t, hostile.Error(), "<script>")
	assert.NotContains(t, hostile.Error(), "\n<script>")

	other := rejected("speed must be between 0.5 and 2.0")
	annotateOfficialVoiceMismatch(other, "any", "eleven-v4", "")
	assert.Equal(t, "status_code=400, speed must be between 0.5 and 2.0", other.ErrorWithStatusCode())
}

func TestAnnotateVoiceNotFoundNamesTheRejectedId(t *testing.T) {
	require.NoError(t, i18n.Init())
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
	c.Request.Header.Set("Accept-Language", "zh-CN")
	rejected := func(message string) *types.NewAPIError {
		return types.WithOpenAIError(types.OpenAIError{Message: message, Type: "upstream_error"}, http.StatusBadRequest)
	}

	found := rejected("The selected voice was not found. 该音色不在本站账号的可用列表里，请先调用 GET /v1/voices 取一个可用音色 id，不要反复重试同一个 id。")
	annotateVoiceNotFound(c, found, "voice-not-in-catalog", "eleven-test", "", nil)
	text := found.ErrorWithStatusCode()
	assert.Contains(t, text, "voice-not-in-catalog")
	assert.Contains(t, text, "voice 参数")
	assert.Contains(t, text, "/v1/voices?model=eleven-test")
	assert.Contains(t, text, "/voice-studio")
	assert.Contains(t, text, "音色工坊")
	assert.Contains(t, text, "status_code=400")
	assert.NotContains(t, text, "请先调用 GET /v1/voices 取")
	assert.Contains(t, found.ToOpenAIError().Message, "voice-not-in-catalog", "the client-visible body must name the id too")

	withNames := rejected("The selected voice was not found.")
	annotateVoiceNotFound(c, withNames, "missing", "eleven-test", "", []string{"查理", "查"})
	assert.Contains(t, withNames.Error(), "你当前可用的音色有：查理, 查")

	withoutNames := rejected("The selected voice was not found.")
	annotateVoiceNotFound(c, withoutNames, "missing", "eleven-test", "", nil)
	assert.Contains(t, withoutNames.Error(), "暂无私有音色")

	other := rejected("speed must be between 0.5 and 2.0")
	annotateVoiceNotFound(c, other, "any", "eleven-test", "", nil)
	assert.Equal(t, "status_code=400, speed must be between 0.5 and 2.0", other.ErrorWithStatusCode())

	unsafe := rejected("The selected voice was not found.")
	annotateVoiceNotFound(c, unsafe, "bad<script>\n~s~tuning", "eleven-test", "", nil)
	assert.NotContains(t, unsafe.Error(), "<script>")
	assert.Contains(t, unsafe.Error(), "badscript")

	control := rejected("The selected voice was not found.")
	annotateVoiceNotFound(c, control, "bad\x1b[31m\n~s~tuning", "eleven-test", "", nil)
	assert.NotContains(t, control.Error(), "\x1b")
	assert.NotContains(t, control.Error(), "\n")

	urlLike := rejected("The selected voice was not found.")
	annotateVoiceNotFound(c, urlLike, "https://11lab.cn/api/voice/share/630940793c615a67449a23a3edc810ee406dbfb", "eleven-v4", "", nil)
	assert.Contains(t, urlLike.Error(), "https://11lab.cn/api/voice/share/630940793c615a67449a23a3edc810ee406dbfb")
	assert.Contains(t, urlLike.Error(), "voice 参数")

	// The three layers word the same failure differently. A user who copied a
	// clone name out of 音色工坊 got the ElevenLabs 404, which used to reach her
	// unannotated.
	for _, upstream := range []string{
		"ElevenLabs HTTP 404: A voice with voice_id 'Krueger' was not found.",
		"ElevenLabs HTTP 400: An invalid ID has been received: 'not-a-real-voice-xyz'. Make sure to provide a correct one.",
		"unknown voice 'fa'（音色不存在；请调用 GET /v1/voices 获取可用音色 id，不要传显示名）",
		"这个音色目前不在可用音色库中。请刷新音色列表并重新选择；自己的克隆请先在音色工坊确认状态。",
	} {
		apiErr := rejected(upstream)
		annotateVoiceNotFound(c, apiErr, "Krueger", "eleven-flash-v2.5", "Krueger", nil)
		live := apiErr.Error()
		assert.Contains(t, live, "音色工坊", upstream)
		assert.Contains(t, live, "/voice-studio", upstream)
		assert.Contains(t, live, "Krueger", "the clone is named, not its UUID")
		assert.NotContains(t, live, "voice_id '", "the raw upstream sentence is replaced")
	}

	english, _ := gin.CreateTestContext(httptest.NewRecorder())
	english.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
	english.Request.Header.Set("Accept-Language", "en")
	localized := rejected("The selected voice was not found.")
	annotateVoiceNotFound(english, localized, "missing-voice", "eleven-v4", "", nil)
	assert.Contains(t, localized.Error(), "voice field")
	assert.Contains(t, localized.Error(), "/v1/voices?model=eleven-v4")
	assert.NotContains(t, localized.Error(), "音色")

	unspecified := rejected("The selected voice was not found.")
	annotateVoiceNotFound(english, unspecified, "\n~s~tuning", "eleven-v4", "", nil)
	assert.Contains(t, unspecified.Error(), "(not provided)")
	assert.NotContains(t, unspecified.Error(), "未提供")

	englishNames := rejected("The selected voice was not found.")
	annotateVoiceNotFound(english, englishNames, "missing-voice", "eleven-v4", "", []string{"Alice", "Bob"})
	assert.Contains(t, englishNames.Error(), "Alice, Bob")
	assert.NotContains(t, englishNames.Error(), "、")
}

func TestAnnotateVoiceMissingOnAccountExplainsTheGroup(t *testing.T) {
	rejected := func(message string) *types.NewAPIError {
		return types.WithOpenAIError(types.OpenAIError{Message: message, Type: "upstream_error"}, http.StatusBadGateway)
	}

	// The facade's English sentence used to reach the client unchanged: 15 live
	// requests from canvas-tts in one day ended here with no advice at all.
	owned := rejected(`status 404: {"error":"voice not found or not owned by you"}`)
	annotateVoiceMissingOnAccount(owned, "3a6f1d5e-73e9-46b4-8fc8-75864d5b0b72", "Krueger")
	live := owned.Error()
	assert.Contains(t, live, "Krueger", "the clone is named, not its UUID")
	assert.Contains(t, live, "/voice-studio")
	assert.Contains(t, live, "搬到官方")
	assert.NotContains(t, live, "语音-第三方")
	assert.NotContains(t, live, "not owned by you")
	assert.NotContains(t, owned.ToOpenAIError().Message, "not owned by you", "the client body is rewritten too")

	// No own clone: the facade's own sentence names the id, so quote that.
	official := rejected(`status 404: {"error":"official voice not found: zh_female_shuangkuaisisi_mars_bigtts"}`)
	annotateVoiceMissingOnAccount(official, "some-other-voice", "")
	assert.Contains(t, official.Error(), "zh_female_shuangkuaisisi_mars_bigtts")
	assert.Contains(t, official.Error(), "官方")

	// Unrelated upstream refusals keep their own explanation.
	other := rejected("stability must be one of [0.0, 0.5, 1.0] for model eleven_v3")
	annotateVoiceMissingOnAccount(other, "Sarah", "")
	assert.Contains(t, other.Error(), "stability must be one of")
}

func TestResolveCloneNamePrefersTheCloneTheGroupCanSpeak(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.UserVoice{}))
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 87, VoiceId: "standard-krueger", VoiceName: "Krueger", Status: "done", CreatedAt: 100,
	}).Error)
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 87, VoiceId: "official-krueger", VoiceName: "Krueger", Status: "done", CreatedAt: 200,
		Engine: model.VoiceEngineOfficial, UpstreamVoiceId: "official-krueger", PromotedFrom: "standard-krueger",
	}).Error)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Set("id", 87)

	// After 搬到官方 both clones share the name. The official group and the
	// retired third-party group both use the official route; an empty group
	// keeps the standard clone.
	assert.Equal(t, "official-krueger", resolveCloneName(c, model.OfficialCloneGroup, "Krueger"))
	assert.Equal(t, "official-krueger", resolveCloneName(c, model.ThirdPartyCloneGroup, "Krueger"))
	assert.Equal(t, "standard-krueger", resolveCloneName(c, "", "krueger"))
}

func TestPromoteOwnCloneForOfficial(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.UserVoice{}))
	for _, voice := range []model.UserVoice{
		{UserId: 87, VoiceId: "standard-krueger", VoiceName: "Krueger", Status: "done"},
		{UserId: 87, VoiceId: "standard-busy", VoiceName: "Busy", Status: "processing"},
		{UserId: 88, VoiceId: "standard-other", VoiceName: "Other", Status: "done", Visibility: model.VoiceVisibilityPublic},
		{UserId: 87, VoiceId: "official-krueger", VoiceName: "Krueger", Status: "done",
			Engine: model.VoiceEngineOfficial, UpstreamVoiceId: "upstream-krueger", Visibility: model.VoiceVisibilityPrivate},
	} {
		require.NoError(t, database.Create(&voice).Error)
	}

	var calls []string
	var promoteErr error
	previous := PromoteCloneForOfficial
	PromoteCloneForOfficial = func(_ context.Context, channelId int, source *model.UserVoice, _ bool) (*model.UserVoice, error) {
		assert.Equal(t, 72, channelId)
		calls = append(calls, source.VoiceId)
		if promoteErr != nil {
			return nil, promoteErr
		}
		return model.GetUserVoiceByVoiceId("official-krueger")
	}
	t.Cleanup(func() { PromoteCloneForOfficial = previous })

	caller := func() *gin.Context {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(http.MethodPost, "/v1/audio/speech", nil)
		c.Set("id", 87)
		return c
	}
	info := func(group string) *relaycommon.RelayInfo {
		return &relaycommon.RelayInfo{UsingGroup: group, ChannelMeta: &relaycommon.ChannelMeta{ChannelId: 72}}
	}

	t.Run("own standard clone in the official group is moved and used", func(t *testing.T) {
		calls = nil
		voice, display, apiErr := promoteOwnCloneForOfficial(caller(), info(model.OfficialCloneGroup), "standard-krueger~s~speed_0.9", "standard-krueger~s~speed_0.9")
		require.Nil(t, apiErr)
		assert.Equal(t, []string{"standard-krueger"}, calls)
		assert.Equal(t, "upstream-krueger~s~speed_0.9", voice, "the adapter gets the official upstream id")
		assert.Equal(t, "official-krueger~s~speed_0.9", display, "error text keeps naming the site id")
	})

	t.Run("everything else passes through untouched", func(t *testing.T) {
		calls = nil
		for _, tc := range []struct {
			group string
			voice string
		}{
			{model.ThirdPartyCloneGroup, "standard-krueger"},
			{model.OfficialCloneGroup, "standard-other"},
			{model.OfficialCloneGroup, "standard-busy"},
			{model.OfficialCloneGroup, "upstream-krueger"},
			{model.OfficialCloneGroup, "Sarah"},
			{model.OfficialCloneGroup, "Krueger"},
		} {
			voice, display, apiErr := promoteOwnCloneForOfficial(caller(), info(tc.group), tc.voice, tc.voice)
			require.Nil(t, apiErr, tc.voice)
			assert.Equal(t, tc.voice, voice)
			assert.Equal(t, tc.voice, display)
		}
		assert.Empty(t, calls)
	})

	t.Run("a refused move says why and what still works", func(t *testing.T) {
		promoteErr = errors.New("本月官方克隆次数已用完，12月14日恢复。这期间先用官方音色（Sarah、Adam、Bella 等）合成，克隆等恢复后再做")
		t.Cleanup(func() { promoteErr = nil })
		_, _, apiErr := promoteOwnCloneForOfficial(caller(), info(model.OfficialCloneGroup), "standard-krueger", "standard-krueger")
		require.NotNil(t, apiErr)
		assert.Equal(t, http.StatusBadRequest, apiErr.StatusCode)
		assert.Contains(t, apiErr.Error(), "「Krueger」")
		assert.Contains(t, apiErr.Error(), "本月官方克隆次数已用完")
		assert.Contains(t, apiErr.Error(), "Sarah")
		assert.NotContains(t, apiErr.Error(), "语音-第三方")
	})
}

func TestPromotedOfficialCopyFallsBackOutsideTheOfficialGroup(t *testing.T) {
	database := setupRelayChannelDB(t)
	require.NoError(t, database.AutoMigrate(&model.UserVoice{}))
	require.NoError(t, database.Create(&model.UserVoice{UserId: 87, VoiceId: "standard-krueger", VoiceName: "Krueger", Status: "done"}).Error)
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 87, VoiceId: "official-krueger", VoiceName: "Krueger", Status: "done",
		Engine: model.VoiceEngineOfficial, UpstreamVoiceId: "upstream-krueger", PromotedFrom: "standard-krueger",
	}).Error)
	require.NoError(t, database.Create(&model.UserVoice{
		UserId: 87, VoiceId: "official-only", VoiceName: "Only", Status: "done",
		Engine: model.VoiceEngineOfficial, UpstreamVoiceId: "upstream-only",
	}).Error)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Set("id", 87)

	// A client that cached the official copy's id keeps working after the
	// token moves to the standard route: the standard clone it came from speaks there.
	voice, display, apiErr := resolveOwnVoice(c, "", "official-krueger")
	require.Nil(t, apiErr)
	assert.Equal(t, "standard-krueger", voice)
	assert.Equal(t, "standard-krueger", display)

	voice, _, apiErr = resolveOwnVoice(c, model.OfficialCloneGroup, "official-krueger")
	require.Nil(t, apiErr)
	assert.Equal(t, "upstream-krueger", voice)

	// An official clone with no standard origin still explains where it works.
	_, _, apiErr = resolveOwnVoice(c, "", "official-only")
	require.NotNil(t, apiErr)
	assert.Contains(t, apiErr.Error(), "API 密钥")
	assert.Contains(t, apiErr.Error(), "语音-官方")
}

func TestVoiceProfileDefaultsFillOnlyMissingSpeechTuning(t *testing.T) {
	previousDB := model.DB
	db, err := gorm.Open(sqlite.Open("file:voice_profile_defaults?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	require.NoError(t, db.AutoMigrate(&model.VoiceProfile{}, &model.UserPronunciationDict{}))
	model.DB = db
	t.Cleanup(func() {
		model.DB = previousDB
		_ = sqlDB.Close()
	})

	require.NoError(t, model.CreateVoiceProfile(&model.VoiceProfile{
		Id:            "profile-default",
		UserId:        7,
		Name:          "Sarah · calm",
		VoiceId:       "Sarah",
		Group:         model.OfficialCloneGroup,
		Model:         "eleven-v4",
		Settings:      `{"stability":0.3,"similarity_boost":0.8,"speed":0.9}`,
		Effects:       `{"environment_id":"hall"}`,
		DictionaryIds: `["dict-abc"]`,
		IsDefault:     true,
		CreatedAt:     1,
		UpdatedAt:     1,
	}))
	require.NoError(t, db.Create(&model.UserPronunciationDict{
		UserId: 7, DictId: "dict-abc", Name: "names", Rules: "[]",
	}).Error)

	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Set("id", 7)
	info := &relaycommon.RelayInfo{UsingGroup: model.OfficialCloneGroup}

	t.Run("fills a bare request", func(t *testing.T) {
		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: "Sarah"}
		applyVoiceProfileDefaults(c, info, request, "Sarah", "Sarah", nil)

		assert.JSONEq(t, `{"stability":0.3,"similarity_boost":0.8,"speed":0.9}`, string(request.VoiceSettings))
		assert.JSONEq(t, `{"environment_id":"hall"}`, string(request.AudioEffects))
		assert.Equal(t, []string{"dict-abc"}, request.PronunciationDictionaryIDs)
	})

	t.Run("a pinned voice tuning outranks the saved profile", func(t *testing.T) {
		common.OptionMapRWMutex.Lock()
		if common.OptionMap == nil {
			common.OptionMap = map[string]string{}
		}
		common.OptionMap["VoiceTuning:Sarah"] = `{"stability":0.2,"similarity_boost":0.9}`
		common.OptionMapRWMutex.Unlock()
		t.Cleanup(func() {
			common.OptionMapRWMutex.Lock()
			delete(common.OptionMap, "VoiceTuning:Sarah")
			common.OptionMapRWMutex.Unlock()
		})

		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: "Sarah"}
		applyVoiceProfileDefaults(c, info, request, "Sarah", "Sarah", nil)

		assert.JSONEq(t, `{"stability":0.2,"similarity_boost":0.9}`, string(request.VoiceSettings))
		// Effects and dictionaries still come from the profile.
		assert.JSONEq(t, `{"environment_id":"hall"}`, string(request.AudioEffects))
	})

	t.Run("explicit settings win", func(t *testing.T) {
		request := &dto.AudioRequest{
			Model: "eleven-v4", Input: "hi", Voice: "Sarah",
			VoiceSettings: []byte(`{"style":0.9}`),
		}
		applyVoiceProfileDefaults(c, info, request, "Sarah", "Sarah", nil)

		assert.JSONEq(t, `{"style":0.9}`, string(request.VoiceSettings))
		assert.JSONEq(t, `{"environment_id":"hall"}`, string(request.AudioEffects))
	})

	t.Run("top-level speed drops the profile speed", func(t *testing.T) {
		speed := 1.2
		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: "Sarah", Speed: &speed}
		applyVoiceProfileDefaults(c, info, request, "Sarah", "Sarah", nil)

		assert.JSONEq(t, `{"stability":0.3,"similarity_boost":0.8}`, string(request.VoiceSettings))
	})

	t.Run("an embedded tuning blob is left alone", func(t *testing.T) {
		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: "Sarah~s~abc"}
		applyVoiceProfileDefaults(c, info, request, "Sarah~s~abc", "Sarah~s~abc", nil)

		assert.Empty(t, request.VoiceSettings)
		assert.Empty(t, request.AudioEffects)
	})

	t.Run("another group is not applied", func(t *testing.T) {
		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: "Sarah"}
		applyVoiceProfileDefaults(c, &relaycommon.RelayInfo{UsingGroup: model.ThirdPartyCloneGroup}, request, "Sarah", "Sarah", nil)

		assert.Empty(t, request.VoiceSettings)
	})

	t.Run("no user session means no lookup", func(t *testing.T) {
		anonymous, _ := gin.CreateTestContext(httptest.NewRecorder())
		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: "Sarah"}
		applyVoiceProfileDefaults(anonymous, info, request, "Sarah", "Sarah", nil)

		assert.Empty(t, request.VoiceSettings)
	})
}

func TestVoiceCharacterBindingAndTuning(t *testing.T) {
	previousDB := model.DB
	db, err := gorm.Open(sqlite.Open("file:voice_character_binding?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	require.NoError(t, db.AutoMigrate(&model.VoiceCharacter{}, &model.VoiceProfile{}, &model.UserPronunciationDict{}))
	model.DB = db
	t.Cleanup(func() {
		model.DB = previousDB
		_ = sqlDB.Close()
	})

	require.NoError(t, model.SaveVoiceCharacter(&model.VoiceCharacter{
		Id:            "char-xia",
		UserId:        7,
		Name:          "小夏",
		VoiceId:       "Sarah",
		Group:         model.OfficialCloneGroup,
		Model:         "eleven-v4",
		Settings:      `{"stability":0.35,"similarity_boost":0.75}`,
		Effects:       `{"environment_id":"hall"}`,
		DictionaryIds: `["dict-abc"]`,
	}))
	require.NoError(t, model.SaveVoiceCharacter(&model.VoiceCharacter{
		Id:      "char-mia",
		UserId:  7,
		Name:    "Mia Summers",
		VoiceId: "Alice",
		Group:   model.OfficialCloneGroup,
		Model:   "eleven-v4",
	}))
	// A character may not shadow a preset: this one must be ignored.
	require.NoError(t, model.SaveVoiceCharacter(&model.VoiceCharacter{
		Id:      "char-sarah",
		UserId:  7,
		Name:    "Sarah",
		VoiceId: "Bella",
		Group:   model.OfficialCloneGroup,
		Model:   "eleven-v4",
	}))
	require.NoError(t, db.Create(&model.UserPronunciationDict{
		UserId: 7, DictId: "dict-abc", Name: "names", Rules: "[]",
	}).Error)

	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Set("id", 7)
	info := &relaycommon.RelayInfo{UsingGroup: model.OfficialCloneGroup}

	t.Run("resolves a name to its bound voice, ignoring case and spacing", func(t *testing.T) {
		character, voice := resolveVoiceCharacter(c, model.OfficialCloneGroup, "mia   summers")
		require.NotNil(t, character)
		assert.Equal(t, "Alice", voice)
	})

	t.Run("keeps the tuning blob the client sent", func(t *testing.T) {
		character, voice := resolveVoiceCharacter(c, model.OfficialCloneGroup, "小夏~s~eyJzdGVwIjoxfQ")
		require.NotNil(t, character)
		assert.Equal(t, "Sarah~s~eyJzdGVwIjoxfQ", voice)

		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: voice}
		applyVoiceProfileDefaults(c, info, request, voice, "小夏~s~eyJzdGVwIjoxfQ", character)
		assert.Empty(t, request.VoiceSettings)
		assert.Empty(t, request.AudioEffects)
	})

	t.Run("a preset name is not shadowed by a character", func(t *testing.T) {
		character, voice := resolveVoiceCharacter(c, model.OfficialCloneGroup, "Sarah")
		assert.Nil(t, character)
		assert.Equal(t, "Sarah", voice)
	})

	t.Run("an unbound name passes through", func(t *testing.T) {
		character, voice := resolveVoiceCharacter(c, model.OfficialCloneGroup, "Nobody")
		assert.Nil(t, character)
		assert.Equal(t, "Nobody", voice)
	})

	t.Run("the character tuning fills only missing fields", func(t *testing.T) {
		character, voice := resolveVoiceCharacter(c, model.OfficialCloneGroup, "小夏")
		require.NotNil(t, character)
		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: voice}
		applyVoiceProfileDefaults(c, info, request, voice, "小夏", character)

		assert.JSONEq(t, `{"stability":0.35,"similarity_boost":0.75}`, string(request.VoiceSettings))
		assert.JSONEq(t, `{"environment_id":"hall"}`, string(request.AudioEffects))
		assert.Equal(t, []string{"dict-abc"}, request.PronunciationDictionaryIDs)
	})

	t.Run("explicit request tuning wins over the character", func(t *testing.T) {
		character, voice := resolveVoiceCharacter(c, model.OfficialCloneGroup, "小夏")
		require.NotNil(t, character)
		request := &dto.AudioRequest{
			Model: "eleven-v4", Input: "hi", Voice: voice,
			VoiceSettings: []byte(`{"style":0.9}`),
		}
		applyVoiceProfileDefaults(c, info, request, voice, "小夏", character)

		assert.JSONEq(t, `{"style":0.9}`, string(request.VoiceSettings))
	})

	t.Run("a dictionary is only attached in the official group", func(t *testing.T) {
		character, _ := resolveVoiceCharacter(c, model.OfficialCloneGroup, "小夏")
		require.NotNil(t, character)
		request := &dto.AudioRequest{Model: "eleven-v4", Input: "hi", Voice: "Sarah"}
		applyVoiceProfileDefaults(c, &relaycommon.RelayInfo{UsingGroup: model.ThirdPartyCloneGroup}, request, "Sarah", "小夏", character)

		assert.Empty(t, request.PronunciationDictionaryIDs)
		assert.JSONEq(t, `{"stability":0.35,"similarity_boost":0.75}`, string(request.VoiceSettings))
	})
}

func TestRejectUnknownVoiceIdSuggestsTheSiteId(t *testing.T) {
	previousDB := model.DB
	db, err := gorm.Open(sqlite.Open("file:voice_near_miss?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	require.NoError(t, db.AutoMigrate(&model.UserVoice{}))
	model.DB = db
	t.Cleanup(func() {
		model.DB = previousDB
		_ = sqlDB.Close()
	})
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 1, VoiceId: "XnDe1QuQLXqPVpkCCA3O", VoiceName: "猫猫鱼",
		Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone,
		Visibility: model.VoiceVisibilityPublic,
	}).Error)

	apiErr := rejectUnknownVoiceId("XnDe1QLXqPVpkCCA3O")
	require.NotNil(t, apiErr)
	assert.Contains(t, apiErr.Error(), "XnDe1QuQLXqPVpkCCA3O")

	assert.Nil(t, rejectUnknownVoiceId("XnDe1QuQLXqPVpkCCA3O"))
	assert.Nil(t, rejectUnknownVoiceId("Sarah"))
}
