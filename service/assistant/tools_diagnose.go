package assistant

import (
	"context"
	"encoding/json"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
)

// Diagnostic tools answer the two questions that dominate relay support:
// "why does my key say no available channel" and "did my top-up go through".
// They only read rows already scoped to the requesting user, and every string
// that comes from an upstream error is stripped of hosts and credentials
// before it reaches the model.

const (
	diagMaxKeys       = 10
	diagMaxLogText    = 300
	diagErrorLookback = 7 * 24 * 60 * 60
)

var (
	diagnosticURLPattern  = regexp.MustCompile(`(?i)\b(?:https?|wss?)://[^\s"'<>]+`)
	diagnosticHostPattern = regexp.MustCompile(`(?i)\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|cn|io|ai|dev|app|xyz|top|shop|site|info|cc|tv|invalid|local|internal)\b(?::\d+)?`)
	diagnosticIPv4Pattern = regexp.MustCompile(`\b\d{1,3}(?:\.\d{1,3}){3}\b`)
)

// SanitizeLogText makes an upstream error message safe to hand to the model:
// sources, hosts and IPs are replaced, then the text is truncated. Upstream
// error bodies are the one place where provider identity leaks into logs.
func SanitizeLogText(text string) string {
	text = diagnosticURLPattern.ReplaceAllString(text, "[url]")
	text = diagnosticHostPattern.ReplaceAllString(text, "[host]")
	text = diagnosticIPv4Pattern.ReplaceAllString(text, "[ip]")
	text = Sanitize(strings.TrimSpace(text))
	runes := []rune(text)
	if len(runes) > diagMaxLogText {
		text = string(runes[:diagMaxLogText]) + "…"
	}
	return text
}

type keyDiagnosis struct {
	Id              int      `json:"id"`
	Name            string   `json:"name"`
	MaskedKey       string   `json:"masked_key"`
	Status          int      `json:"status"`
	StatusText      string   `json:"status_text"`
	Group           string   `json:"group"`
	EffectiveGroups []string `json:"effective_groups"`
	ModelLimits     []string `json:"model_limits,omitempty"`
	RemainQuota     string   `json:"remain_quota"`
	CanCall         *bool    `json:"can_call,omitempty"`
	Reason          string   `json:"reason,omitempty"`
}

type modelDiagnosis struct {
	Name              string   `json:"name"`
	SellableGroups    []string `json:"sellable_groups"`
	UserGroupHasModel bool     `json:"user_group_has_model"`
	Status            string   `json:"status"`
	Note              string   `json:"note,omitempty"`
}

type accessDiagnosis struct {
	UserGroup    string          `json:"user_group"`
	UsableGroups []string        `json:"usable_groups"`
	Model        *modelDiagnosis `json:"model,omitempty"`
	Keys         []keyDiagnosis  `json:"keys"`
	Hints        []string        `json:"hints,omitempty"`
}

func executeDiagnoseAccess(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	var args struct {
		Model string `json:"model"`
		Limit int    `json:"limit"`
	}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	args.Model = strings.TrimSpace(args.Model)
	if len([]rune(args.Model)) > 128 {
		return ToolResult{}, toolErrorf("模型名过长")
	}
	if args.Limit <= 0 {
		args.Limit = 5
	}
	if args.Limit > diagMaxKeys {
		args.Limit = diagMaxKeys
	}

	userGroup := userGroup(env.UserID)
	usable := service.GetUserUsableGroups(userGroup)
	usableNames := make([]string, 0, len(usable))
	for name := range usable {
		usableNames = append(usableNames, name)
	}
	sort.Strings(usableNames)

	report := accessDiagnosis{
		UserGroup:    userGroup,
		UsableGroups: usableNames,
		Keys:         make([]keyDiagnosis, 0, args.Limit),
	}

	var sellable []string
	if args.Model != "" {
		// Copy before sorting: GetModelEnableGroups returns the shared cache slice.
		sellable = append([]string(nil), model.GetModelEnableGroups(args.Model)...)
		sort.Strings(sellable)
		diagnosis := &modelDiagnosis{
			Name:              args.Model,
			SellableGroups:    sellable,
			UserGroupHasModel: containsGroup(sellable, userGroup),
		}
		switch {
		case len(sellable) == 0:
			diagnosis.Status = "not_offered"
			diagnosis.Note = "本站目前没有上架这个模型，或模型名不匹配。"
		case diagnosis.UserGroupHasModel:
			diagnosis.Status = "available"
		default:
			diagnosis.Status = "group_mismatch"
			diagnosis.Note = "这个模型在本站有售，但不包含你当前的分组。"
		}
		report.Model = diagnosis
	}

	total, err := model.CountUserTokens(env.UserID)
	if err != nil {
		return ToolResult{}, toolErrorf("查询密钥失败，请稍后再试")
	}
	tokens, err := model.GetAllUserTokens(env.UserID, 0, args.Limit)
	if err != nil {
		return ToolResult{}, toolErrorf("查询密钥失败，请稍后再试")
	}
	for i := range tokens {
		report.Keys = append(report.Keys, diagnoseKeyAccess(*tokens[i], userGroup, usable, args.Model, sellable))
	}

	report.Hints = diagnoseHints(report, total)
	return ToolResult{ModelContent: okData(map[string]any{
		"total_keys": total,
		"diagnosis":  report,
		"note":       "只能看到掩码。判断依据是分组与模型上架情况；如果都正常仍报无可用渠道，可能是上游临时不可用。",
	})}, nil
}

func diagnoseKeyAccess(token model.Token, userGroup string, usable map[string]string, modelName string, sellable []string) keyDiagnosis {
	out := keyDiagnosis{
		Id:          token.Id,
		Name:        Sanitize(token.Name),
		MaskedKey:   model.MaskTokenKey(token.Key),
		Status:      token.Status,
		StatusText:  tokenStatusText(token.Status),
		Group:       token.Group,
		RemainQuota: logger.FormatQuota(token.RemainQuota),
	}
	if token.ModelLimitsEnabled {
		limits := token.GetModelLimits()
		if len(limits) > 20 {
			limits = limits[:20]
		}
		out.ModelLimits = limits
	}

	groups := keyEffectiveGroups(token, userGroup)
	out.EffectiveGroups = groups

	if token.Status != common.TokenStatusEnabled {
		out.Reason = "key_" + out.StatusText
		return out
	}
	if token.ExpiredTime != -1 && token.ExpiredTime < time.Now().Unix() {
		out.Reason = "key_expired"
		return out
	}
	if !token.UnlimitedQuota && token.RemainQuota <= 0 {
		out.Reason = "key_quota_exhausted"
		return out
	}
	if modelName == "" {
		return out
	}

	if token.ModelLimitsEnabled && !containsGroup(token.GetModelLimits(), modelName) {
		out.Reason = "model_excluded_by_key_limits"
		return out
	}
	if len(sellable) == 0 {
		out.Reason = "model_not_offered"
		return out
	}
	serving := false
	usableGroup := false
	for _, group := range groups {
		if groupUsableForUser(userGroup, group, usable) {
			usableGroup = true
		}
		if groupUsableForUser(userGroup, group, usable) && containsGroup(sellable, group) {
			serving = true
			break
		}
	}
	canCall := serving
	out.CanCall = &canCall
	switch {
	case serving:
		out.Reason = "ok"
	case !usableGroup:
		out.Reason = "group_not_usable_for_user"
	default:
		out.Reason = "group_not_serving_model"
	}
	return out
}

// keyEffectiveGroups mirrors channel selection: an explicit token group wins,
// "auto" spreads over the token's auto groups, and an empty group inherits the
// user group.
func keyEffectiveGroups(token model.Token, userGroup string) []string {
	switch token.Group {
	case "":
		return []string{userGroup}
	case "auto":
		groups, err := token.GetAutoGroups()
		if err != nil || len(groups) == 0 {
			return []string{}
		}
		return groups
	default:
		return []string{token.Group}
	}
}

func groupUsableForUser(userGroup, group string, usable map[string]string) bool {
	if group == "" {
		return false
	}
	if group == userGroup {
		return true
	}
	_, ok := usable[group]
	return ok
}

func diagnoseHints(report accessDiagnosis, totalKeys int64) []string {
	hints := make([]string, 0, 4)
	if totalKeys == 0 {
		hints = append(hints, "你还没有创建 API 密钥，请到控制台的 API 密钥页面创建。")
	}
	if report.Model == nil {
		return hints
	}
	switch report.Model.Status {
	case "not_offered":
		hints = append(hints, "模型名可能拼写不一致，请到模型广场复制完整模型名。")
	case "group_mismatch":
		hints = append(hints, "你的分组是 "+report.UserGroup+"，该模型只在分组 "+strings.Join(report.Model.SellableGroups, "、")+" 中提供。")
	}
	for _, key := range report.Keys {
		switch key.Reason {
		case "group_not_serving_model":
			hints = append(hints, "密钥「"+key.Name+"」的分组不提供这个模型。")
		case "group_not_usable_for_user":
			hints = append(hints, "密钥「"+key.Name+"」的分组不在你当前可用的分组里。")
		case "model_excluded_by_key_limits":
			hints = append(hints, "密钥「"+key.Name+"」设置了模型限制，不包含这个模型。")
		}
	}
	if len(hints) > 4 {
		hints = hints[:4]
	}
	return hints
}

func executeRecentRequestErrors(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	var args struct {
		Model string `json:"model"`
		Limit int    `json:"limit"`
	}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	args.Model = strings.TrimSpace(args.Model)
	if len([]rune(args.Model)) > 128 {
		return ToolResult{}, toolErrorf("模型名过长")
	}
	if args.Limit <= 0 {
		args.Limit = 5
	}
	if args.Limit > 10 {
		args.Limit = 10
	}

	filter := model.LogFilter{
		Type:           model.LogTypeError,
		StartTimestamp: time.Now().Unix() - diagErrorLookback,
		ModelName:      args.Model,
	}
	logs, total, err := model.GetUserLogs(env.UserID, filter, 0, args.Limit)
	if err != nil {
		return ToolResult{}, toolErrorf("查询错误日志失败，请稍后再试")
	}
	items := make([]map[string]any, 0, len(logs))
	hints := make([]string, 0, 2)
	for _, entry := range logs {
		items = append(items, map[string]any{
			"time":       entry.CreatedAt,
			"model":      entry.ModelName,
			"token_name": Sanitize(entry.TokenName),
			"request_id": entry.RequestId,
			"message":    SanitizeLogText(entry.Content),
		})
		for _, hint := range relayErrorHints(entry.Content) {
			if !containsGroup(hints, hint) {
				hints = append(hints, hint)
			}
		}
	}
	return ToolResult{ModelContent: okData(map[string]any{
		"window_days": 7,
		"total":       total,
		"errors":      items,
		"hints":       hints,
		"note":        "只返回最近 7 天你自己账号的失败请求；上游主机名与 IP 已被隐藏。hints 是按错误类型给出的站内操作建议。",
	})}, nil
}

// relayErrorHints turns recurring upstream error strings into the site action a
// user can actually take. The adapter's own wording names internal endpoints
// (GET /v1/voices), which a site user cannot call; repeating it sends them in a
// loop. Matching is substring-based on the already-stored log text.
func relayErrorHints(content string) []string {
	text := strings.ToLower(content)
	switch {
	case strings.Contains(text, "voice was not found"):
		return []string{"音色用不了：请用户打开「音色工坊」页面，在音色下拉列表里重新选一个音色再点生成；刚克隆的音色要等显示「已完成」。接程序的用户可以用自己的密钥访问 GET /v1/voices?model=<模型> 查可用音色。日志里会带出出问题的那个音色编号，直接告诉用户是哪一个，别让他继续用它重试。"}
	case strings.Contains(text, "该音色不可由当前账号使用"):
		return []string{"这个音色是别人克隆的、只给本人用：请改用你自己克隆的音色，或者在「音色工坊」里换一个公开音色。"}
	case strings.Contains(text, "speed must be between"):
		return []string{"语速只能填 0.5 到 2.0 之间的数字（1 是正常速度），超出范围会被服务端拒绝。"}
	case strings.Contains(text, "quota") && strings.Contains(text, "exceed"):
		return []string{"额度不够用了：到「钱包」页面充值（顶部菜单 → 钱包），或者换一个还有额度的密钥。"}
	case strings.Contains(text, "invalid api key"), strings.Contains(text, "invalid token"), strings.Contains(text, "incorrect api key"):
		return []string{"密钥无效：打开「API 密钥」页面，重新完整复制那个 Key（以 sk- 开头的一长串），确认它没有被删除或停用。"}
	}
	return nil
}

func executeLookupPaymentOrder(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	var args struct {
		TradeNo string `json:"trade_no"`
		Limit   int    `json:"limit"`
	}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	args.TradeNo = strings.TrimSpace(args.TradeNo)
	if len([]rune(args.TradeNo)) > 128 {
		return ToolResult{}, toolErrorf("订单号过长")
	}
	if args.Limit <= 0 {
		args.Limit = 5
	}
	if args.Limit > 10 {
		args.Limit = 10
	}

	orders := make([]*model.TopUp, 0, args.Limit)
	if args.TradeNo != "" {
		order := model.GetTopUpByTradeNo(args.TradeNo)
		if order == nil || order.UserId != env.UserID {
			return ToolResult{ModelContent: map[string]any{
				"ok":      false,
				"error":   "order_not_found",
				"message": "没有找到这个订单号，请确认复制完整，或只查最近订单。",
			}}, nil
		}
		orders = append(orders, order)
	} else {
		page := &common.PageInfo{Page: 1, PageSize: args.Limit}
		rows, _, err := model.GetUserTopUps(env.UserID, page)
		if err != nil {
			return ToolResult{}, toolErrorf("查询充值记录失败，请稍后再试")
		}
		orders = append(orders, rows...)
	}

	items := make([]map[string]any, 0, len(orders))
	hints := make([]string, 0, 1)
	now := time.Now().Unix()
	for _, order := range orders {
		items = append(items, map[string]any{
			"trade_no":      order.TradeNo,
			"amount":        order.Amount,
			"money":         order.Money,
			"status":        order.Status,
			"payment":       order.PaymentMethod,
			"create_time":   order.CreateTime,
			"complete_time": order.CompleteTime,
		})
		if order.Status == common.TopUpStatusPending && now-order.CreateTime > 30*60 {
			hints = append(hints, "订单 "+order.TradeNo+" 仍是待支付/未到账状态，超过 30 分钟请带订单号联系站长核对。")
		}
	}
	return ToolResult{ModelContent: okData(map[string]any{
		"orders": items,
		"hints":  hints,
		"note":   "只返回最近 30 天你自己账号的充值订单。",
	})}, nil
}
