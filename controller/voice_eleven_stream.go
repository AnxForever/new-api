package controller

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

const (
	maxElevenTimestampsRunes  = 5000
	maxElevenStreamInputRunes = 20000
	maxElevenWSFrameBytes     = 1 << 20
)

// elevenStreamOriginAllowed closes the cross-site WebSocket hijacking hole
// without breaking the clients this endpoint exists for. An absent Origin is a
// non-browser caller (CLI, SDK, server) and is fine; a same-host Origin is the
// dashboard. A cross-origin page is only let in when it presents an explicit
// xi-api-key, because a hijacking page rides the browser's own credentials and
// cannot produce one. The token check still runs afterwards either way.
func elevenStreamOriginAllowed(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Host == "" {
		return false
	}
	if strings.EqualFold(parsed.Host, r.Host) {
		return true
	}
	return strings.TrimSpace(r.Header.Get("xi-api-key")) != ""
}

var elevenStreamUpgrader = websocket.Upgrader{
	CheckOrigin: elevenStreamOriginAllowed,
}

var elevenModelIDToSite = map[string]string{
	"eleven_v3":                "eleven-v3",
	"eleven-v3":                "eleven-v3",
	"eleven_v3_conversational": "eleven-v3-conversational",
	"eleven-v3-conversational": "eleven-v3-conversational",
	"eleven_v4":                "eleven-v4",
	"eleven-v4":                "eleven-v4",
	"eleven_v4_turbo":          "eleven-v4-turbo",
	"eleven-v4-turbo":          "eleven-v4-turbo",
	"eleven_multilingual_v2":   "eleven-multilingual-v2",
	"eleven-multilingual-v2":   "eleven-multilingual-v2",
	"eleven_flash_v2_5":        "eleven-flash-v2.5",
	"eleven-flash-v2.5":        "eleven-flash-v2.5",
	"eleven_turbo_v2_5":        "eleven-turbo-v2.5",
	"eleven-turbo-v2.5":        "eleven-turbo-v2.5",
	"eleven_turbo_v2":          "eleven-turbo-v2",
	"eleven-turbo-v2":          "eleven-turbo-v2",
	"eleven_flash_v2":          "eleven-flash-v2",
	"eleven-flash-v2":          "eleven-flash-v2",
	"tts-1":                    "eleven-v4-turbo",
	"tts-1-hd":                 "eleven-v4",
}

func resolveElevenSiteModel(raw string, fallback string) (string, bool) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" {
		return fallback, true
	}
	mapped, ok := elevenModelIDToSite[trimmed]
	return mapped, ok
}

func resolveVoiceForElevenEndpoint(c *gin.Context, voiceParam string) (string, []string, map[string]any, string, error) {
	trimmed := strings.TrimSpace(voiceParam)
	if trimmed == "" {
		return "", nil, nil, "", fmt.Errorf("请提供音色 ID 或名称")
	}
	userId := c.GetInt("id")
	if model.DB != nil && userId > 0 {
		if ch, err := model.GetVoiceCharacterByName(userId, model.OfficialCloneGroup, trimmed); err == nil && ch != nil && strings.TrimSpace(ch.VoiceId) != "" {
			trimmed = strings.TrimSpace(ch.VoiceId)
		}
		if record, err := model.GetUserVoiceBySpeechId(trimmed); err == nil && record != nil {
			if record.UserId != userId && record.Visibility != model.VoiceVisibilityPublic {
				return "", nil, nil, "", fmt.Errorf("这个音色不可由当前账号使用")
			}
			return record.VoiceId, nil, nil, "", nil
		}
		if record, err := model.GetUserVoiceByName(userId, trimmed); err == nil && record != nil {
			if record.Engine != model.VoiceEngineOfficial {
				return "", nil, nil, "", fmt.Errorf("该接口仅支持官方音色，请先在音色工坊将该克隆「搬到官方」")
			}
			return record.VoiceId, nil, nil, "", nil
		}
	}
	return trimmed, nil, nil, "", nil
}

type elevenWithTimestampsRequest struct {
	Text                       string         `json:"text"`
	ModelID                    string         `json:"model_id"`
	VoiceSettings              map[string]any `json:"voice_settings,omitempty"`
	LanguageCode               string         `json:"language_code,omitempty"`
	PronunciationDictionaryIDs []string       `json:"pronunciation_dictionary_ids,omitempty"`
	AudioEffects               map[string]any `json:"audio_effects,omitempty"`
	OutputFormat               string         `json:"output_format,omitempty"`
}

// CreateElevenWithTimestamps handles POST /v1/text-to-speech/:voice_id/with-timestamps
// returning ElevenLabs JSON {audio_base64, alignment, normalized_alignment}.
func CreateElevenWithTimestamps(c *gin.Context) {
	voiceId := strings.TrimSpace(c.Param("voice_id"))
	if voiceId == "" {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "请填写 voice_id")
		return
	}
	if c.Request.Body == nil {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "请求体不能为空")
		return
	}
	var req elevenWithTimestampsRequest
	if err := common.DecodeJson(io.LimitReader(c.Request.Body, maxOfficialVoiceJSON), &req); err != nil {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "请求参数格式不正确")
		return
	}
	text := req.Text
	if strings.TrimSpace(text) == "" {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "text 不能为空")
		return
	}
	charCount := utf8.RuneCountInString(text)
	if charCount > maxElevenTimestampsRunes {
		respondVoiceRequestError(c, false, http.StatusBadRequest, fmt.Sprintf("单次请求文本不能超过 %d 字符", maxElevenTimestampsRunes))
		return
	}
	siteModel, ok := resolveElevenSiteModel(req.ModelID, "eleven-v3")
	if !ok {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "不支持的 model_id")
		return
	}

	resolvedVoice, _, _, _, err := resolveVoiceForElevenEndpoint(c, voiceId)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusBadRequest, err.Error())
		return
	}
	if len(req.PronunciationDictionaryIDs) > 0 && model.DB != nil {
		if err := model.VerifyUserPronunciationDicts(c.GetInt("id"), req.PronunciationDictionaryIDs); err != nil {
			respondVoiceRequestError(c, false, http.StatusBadRequest, err.Error())
			return
		}
	}

	channel, usingGroup, err := resolveOfficialVoiceBillingChannel(c, siteModel, false)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusForbidden, err.Error())
		return
	}
	userCache, err := model.GetUserCache(c.GetInt("id"))
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusInternalServerError, "读取用户信息失败")
		return
	}
	quota, snap, clamp, err := service.ComputeVoiceCharQuota(siteModel, userCache.Group, usingGroup, charCount)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusInternalServerError, "计费配置出错，请联系站长")
		return
	}
	info, err := service.NewVoiceBillingRelayInfo(c, siteModel, usingGroup, false, snap, clamp)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusInternalServerError, "初始化计费会话失败")
		return
	}
	if apiErr := service.PreConsumeBilling(c, quota, info); apiErr != nil {
		respondVoiceBillingError(c, false, apiErr)
		return
	}

	adapterPayload := map[string]any{
		"model": siteModel,
		"input": text,
		"voice": resolvedVoice,
	}
	if req.VoiceSettings != nil {
		adapterPayload["voice_settings"] = req.VoiceSettings
	}
	if strings.TrimSpace(req.LanguageCode) != "" {
		adapterPayload["language_code"] = strings.TrimSpace(req.LanguageCode)
	}
	if len(req.PronunciationDictionaryIDs) > 0 {
		adapterPayload["pronunciation_dictionary_ids"] = req.PronunciationDictionaryIDs
	}
	if req.AudioEffects != nil {
		adapterPayload["audio_effects"] = req.AudioEffects
	}
	outputFormat := strings.TrimSpace(req.OutputFormat)
	if outputFormat == "" {
		outputFormat = strings.TrimSpace(c.Query("output_format"))
	}
	if outputFormat != "" {
		adapterPayload["output_format"] = outputFormat
	}

	encoded, err := common.Marshal(adapterPayload)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, charCount, clamp, []*common.Message{common.NewMessage("Timestamps encode failed")})
		respondVoiceRequestError(c, false, http.StatusInternalServerError, "编码请求失败")
		return
	}
	targetURL := strings.TrimRight(channel.GetBaseURL(), "/") + "/v1/audio/speech/with-timestamps"
	if outputFormat != "" {
		targetURL += "?output_format=" + url.QueryEscape(outputFormat)
	}
	httpReq, err := http.NewRequestWithContext(c.Request.Context(), http.MethodPost, targetURL, bytes.NewReader(encoded))
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, charCount, clamp, []*common.Message{common.NewMessage("Timestamps request build failed")})
		respondVoiceRequestError(c, false, http.StatusInternalServerError, "请求上游失败")
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])

	resp, err := officialVoiceClient.Do(httpReq)
	if err != nil {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, charCount, clamp, []*common.Message{common.NewMessage("Timestamps upstream failed")})
		respondVoiceRequestError(c, false, http.StatusBadGateway, "语音合成请求失败，额度已退还，请稍后再试")
		return
	}
	defer service.CloseResponseBodyGracefully(resp)
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceAudio+1))
	if err != nil || len(body) > maxOfficialVoiceAudio {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, charCount, clamp, []*common.Message{common.NewMessage("Timestamps response read failed")})
		respondVoiceRequestError(c, false, http.StatusBadGateway, "读取合成结果失败，额度已退还，请稍后再试")
		return
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		service.SettleVoiceOperationBilling(c, info, channel.Id, 0, charCount, clamp, []*common.Message{common.NewMessage("Timestamps upstream rejected")})
		c.Data(resp.StatusCode, "application/json; charset=utf-8", body)
		return
	}

	service.SettleVoiceOperationBilling(
		c,
		info,
		channel.Id,
		quota,
		charCount,
		clamp,
		[]*common.Message{common.NewMessage(fmt.Sprintf("ElevenLabs with-timestamps (%d chars)", charCount))},
	)
	c.Data(http.StatusOK, "application/json; charset=utf-8", body)
}

type officialWSTarget struct {
	WSURL              string           `json:"ws_url"`
	XiAPIKey           string           `json:"xi_api_key"`
	ModelID            string           `json:"model_id"`
	UpstreamVoiceID    string           `json:"upstream_voice_id"`
	DictionaryLocators []map[string]any `json:"dictionary_locators,omitempty"`
}

func resolveOfficialWSTarget(c *gin.Context, channel *model.Channel, siteModel, voice string, dictionaryIDs []string) (*officialWSTarget, error) {
	body, err := common.Marshal(map[string]any{
		"model":                        siteModel,
		"voice":                        voice,
		"pronunciation_dictionary_ids": dictionaryIDs,
	})
	if err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(channel.GetBaseURL(), "/") + "/v1/internal/official-speech-ws-target"
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+channel.GetKeys()[0])
	resp, err := voiceProxyClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer service.CloseResponseBodyGracefully(resp)
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxOfficialVoiceJSON))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return nil, fmt.Errorf("%s", upstreamVoiceMessage(resp.StatusCode, raw))
	}
	var target officialWSTarget
	if err := common.Unmarshal(raw, &target); err != nil {
		return nil, err
	}
	if strings.TrimSpace(target.WSURL) == "" {
		return nil, fmt.Errorf("语音通道未返回可用的 WebSocket 地址")
	}
	return &target, nil
}

// ElevenStreamInputWebSocket bridges ElevenLabs stream-input WebSocket sessions
// (GET /v1/text-to-speech/:voice_id/stream-input) with pooled key lookup,
// character quota reservation, settlement, and consume logging.
func ElevenStreamInputWebSocket(c *gin.Context) {
	if !websocket.IsWebSocketUpgrade(c.Request) {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "WebSocket 升级请求无效")
		return
	}
	voiceId := strings.TrimSpace(c.Param("voice_id"))
	if voiceId == "" {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "请填写 voice_id")
		return
	}
	siteModel, ok := resolveElevenSiteModel(c.Query("model_id"), "eleven-flash-v2.5")
	if !ok {
		respondVoiceRequestError(c, false, http.StatusBadRequest, "不支持的 model_id")
		return
	}
	resolvedVoice, _, _, _, err := resolveVoiceForElevenEndpoint(c, voiceId)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusBadRequest, err.Error())
		return
	}

	channel, usingGroup, err := resolveOfficialVoiceBillingChannel(c, siteModel, false)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusForbidden, err.Error())
		return
	}
	userCache, err := model.GetUserCache(c.GetInt("id"))
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusInternalServerError, "读取用户信息失败")
		return
	}
	if userCache.Quota <= 0 {
		respondVoiceRequestError(c, false, http.StatusForbidden, "余额不足，请充值后再使用流式语音合成")
		return
	}

	target, err := resolveOfficialWSTarget(c, channel, siteModel, resolvedVoice, nil)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusBadRequest, err.Error())
		return
	}

	upstreamURL, err := url.Parse(target.WSURL)
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusBadGateway, "上游 WebSocket 地址无效")
		return
	}
	q := upstreamURL.Query()
	if target.ModelID != "" {
		q.Set("model_id", target.ModelID)
	}
	for _, key := range []string{"output_format", "language_code", "sync_alignment", "inactivity_timeout", "enable_ssml_parsing", "enable_logging", "optimize_streaming_latency"} {
		if val := strings.TrimSpace(c.Query(key)); val != "" {
			q.Set(key, val)
		}
	}
	upstreamURL.RawQuery = q.Encode()

	dialHeader := http.Header{}
	if target.XiAPIKey != "" {
		dialHeader.Set("xi-api-key", target.XiAPIKey)
	}
	dialer := websocket.Dialer{HandshakeTimeout: 15 * time.Second}
	upstreamWS, resp, err := dialer.DialContext(c.Request.Context(), upstreamURL.String(), dialHeader)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		respondVoiceRequestError(c, false, http.StatusBadGateway, "连接上游流式语音服务失败，请稍后再试")
		return
	}
	defer func() { _ = upstreamWS.Close() }()

	clientWS, err := elevenStreamUpgrader.Upgrade(c.Writer, c.Request, nil)
	if err != nil {
		logger.LogWarn(c, "failed to upgrade stream-input websocket: %v", err)
		return
	}
	defer func() { _ = clientWS.Close() }()

	clientWS.SetReadLimit(maxElevenWSFrameBytes)
	upstreamWS.SetReadLimit(maxOfficialVoiceAudio)

	info, err := service.NewVoiceBillingRelayInfo(c, siteModel, usingGroup, false, nil, nil)
	if err != nil {
		return
	}
	info.IsStream = true

	var (
		totalChars    int
		totalQuota    int
		lastClamp     *common.QuotaClamp
		billingClosed bool
		closeMu       sync.Mutex
		clientWriteMu sync.Mutex
		upWriteMu     sync.Mutex
	)

	sendWSClose := func(ws *websocket.Conn, mu *sync.Mutex, code int, reason string) {
		mu.Lock()
		defer mu.Unlock()
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(3*time.Second))
	}

	var wg sync.WaitGroup
	wg.Add(2)

	// Upstream -> Client pump
	go func() {
		defer wg.Done()
		// Closing the peer is what bounds the session: a peer that ignores the
		// close frame we send would otherwise leave the other pump blocked in
		// ReadMessage, wg.Wait() waiting, and this session's quota never settled.
		defer func() { _ = clientWS.Close() }()
		for {
			msgType, data, readErr := upstreamWS.ReadMessage()
			if readErr != nil {
				closeMu.Lock()
				alreadyClosed := billingClosed
				billingClosed = true
				closeMu.Unlock()
				if !alreadyClosed {
					sendWSClose(clientWS, &clientWriteMu, websocket.CloseNormalClosure, "")
				}
				return
			}
			clientWriteMu.Lock()
			writeErr := clientWS.WriteMessage(msgType, data)
			clientWriteMu.Unlock()
			if writeErr != nil {
				return
			}
		}
	}()

	// Client -> Upstream pump (validates, reserves incrementally, strips user key)
	go func() {
		defer wg.Done()
		defer func() { _ = upstreamWS.Close() }()
		for {
			msgType, data, readErr := clientWS.ReadMessage()
			if readErr != nil {
				sendWSClose(upstreamWS, &upWriteMu, websocket.CloseNormalClosure, "")
				return
			}
			if msgType != websocket.TextMessage {
				continue
			}
			var frame map[string]any
			if err := common.Unmarshal(data, &frame); err != nil {
				sendWSClose(clientWS, &clientWriteMu, websocket.ClosePolicyViolation, "invalid JSON message")
				sendWSClose(upstreamWS, &upWriteMu, websocket.CloseNormalClosure, "")
				return
			}
			// Never leak caller's sk- key or arbitrary overrides into upstream.
			delete(frame, "xi_api_key")
			if textVal, hasText := frame["text"].(string); hasText {
				trimmedText := strings.TrimSpace(textVal)
				if trimmedText != "" {
					chunkRunes := utf8.RuneCountInString(textVal)
					if totalChars+chunkRunes > maxElevenStreamInputRunes {
						sendWSClose(clientWS, &clientWriteMu, websocket.ClosePolicyViolation, "stream character limit exceeded")
						sendWSClose(upstreamWS, &upWriteMu, websocket.CloseNormalClosure, "")
						return
					}
					nextChars := totalChars + chunkRunes
					nextQuota, snap, clamp, qErr := service.ComputeVoiceCharQuota(siteModel, userCache.Group, usingGroup, nextChars)
					if qErr != nil || clamp != nil {
						// A saturated quota must end the session instead of
						// wrapping, but the clamp still has to reach the consume
						// log, so it is carried into the settlement below.
						lastClamp = clamp
						sendWSClose(clientWS, &clientWriteMu, websocket.ClosePolicyViolation, "billing calculation failed")
						sendWSClose(upstreamWS, &upWriteMu, websocket.CloseNormalClosure, "")
						return
					}
					info.TieredBillingSnapshot = snap
					if info.Billing == nil {
						if preErr := service.PreConsumeBilling(c, nextQuota, info); preErr != nil {
							sendWSClose(clientWS, &clientWriteMu, websocket.ClosePolicyViolation, "insufficient quota")
							sendWSClose(upstreamWS, &upWriteMu, websocket.CloseNormalClosure, "")
							return
						}
					} else if err := info.Billing.Reserve(nextQuota); err != nil {
						sendWSClose(clientWS, &clientWriteMu, websocket.ClosePolicyViolation, "insufficient quota")
						sendWSClose(upstreamWS, &upWriteMu, websocket.CloseNormalClosure, "")
						return
					}
					totalChars = nextChars
					totalQuota = nextQuota
				}
			}
			if len(target.DictionaryLocators) > 0 {
				if _, exists := frame["pronunciation_dictionary_locators"]; !exists {
					if t, has := frame["text"].(string); has && t != "" {
						frame["pronunciation_dictionary_locators"] = target.DictionaryLocators
					}
				}
			}
			forwarded, err := common.Marshal(frame)
			if err != nil {
				continue
			}
			upWriteMu.Lock()
			writeErr := upstreamWS.WriteMessage(websocket.TextMessage, forwarded)
			upWriteMu.Unlock()
			if writeErr != nil {
				return
			}
		}
	}()

	wg.Wait()

	// A clamp alone still settles: the refund path is where the saturation
	// marker reaches the consume log.
	if info.Billing != nil || totalChars > 0 || lastClamp != nil {
		service.SettleVoiceOperationBilling(
			c,
			info,
			channel.Id,
			totalQuota,
			totalChars,
			lastClamp,
			[]*common.Message{common.NewMessage(fmt.Sprintf("ElevenLabs stream-input (%d chars)", totalChars))},
		)
	}
}
