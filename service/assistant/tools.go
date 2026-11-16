package assistant

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/QuantumNous/new-api/setting/billing_setting"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/google/uuid"
)

// ToolError is a safe, model-readable tool failure. The message must never
// contain upstream details or credentials.
type ToolError struct {
	Message string
}

func (e *ToolError) Error() string { return e.Message }

func toolErrorf(format string, args ...any) error {
	return &ToolError{Message: fmt.Sprintf(format, args...)}
}

type toolEnv struct {
	Cfg     assistant_setting.AssistantSetting
	UserID  int
	BaseURL string
}

type PendingProposal struct {
	ActionID  string
	Nonce     string
	Kind      string
	Summary   map[string]any
	ExpiresAt int64
}

type ToolResult struct {
	ModelContent any
	Pending      *PendingProposal
	// Support is set by the handoff tool so the browser can show the transfer
	// card without waiting for the model to repeat the ticket in prose.
	Support *SupportTicketResult
}

type ToolSpec struct {
	Name        string
	Description string
	Parameters  json.RawMessage
	Write       bool
	Execute     func(ctx context.Context, env toolEnv, args json.RawMessage) (ToolResult, error)
}

// CreateKeyPayload is the server-side payload of a pending create-key action.
// The confirmation endpoint reads this, never client arguments.
type CreateKeyPayload struct {
	Name        string `json:"name"`
	ExpiredDays *int   `json:"expired_days,omitempty"`
}

var readOnlySpecs = []ToolSpec{
	{
		Name:        "get_my_balance",
		Description: "查询当前登录用户自己的余额和已用额度。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
		Execute:     executeGetBalance,
	},
	{
		Name:        "list_my_api_keys",
		Description: "列出当前登录用户自己的 API 密钥（只返回掩码，不返回完整密钥）。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"limit":{"type":"integer","minimum":1,"maximum":20,"default":10}},"additionalProperties":false}`),
		Execute:     executeListKeys,
	},
	{
		Name:        "get_model_price",
		Description: "查询本站某个模型的用户价格（不是上游成本）。模型名称可使用展示名，空格、下划线与连字符等价，但版本号必须保留。用户漏写 v 时（如 elevenflash2.5）会按同一版本的写法返回 name_match=spelling；查询不到时返回 candidates，需向用户确认后再查，不要把它当作同一型号。可指定用户有权选择的分组；不指定时分别列出可用分组的价格。按返回的字符、图片、token 或请求单位解释，不混用分组或单位。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"model":{"type":"string","maxLength":128},"group":{"type":"string","maxLength":128,"description":"要查询的调用分组；省略则列出用户可选分组内的报价"},"limit":{"type":"integer","minimum":1,"maximum":10,"default":5,"description":"最多返回的分组报价条数；has_more=true时可指定group继续查询"}},"required":["model"],"additionalProperties":false}`),
		Execute:     executeGetPrice,
	},
	{
		Name:        "generate_api_call_example",
		Description: "按模型能力生成调用本站 API 的示例代码，Key 使用占位符。纯生图模型使用 Images 接口，请保留工具返回的 endpoint 和请求格式，不要改成聊天接口。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"model":{"type":"string","maxLength":128},"language":{"type":"string","enum":["curl","python","node"],"default":"curl"}},"required":["model"],"additionalProperties":false}`),
		Execute:     executeCallExample,
	},
	{
		Name:        "diagnose_api_access",
		Description: "排查「无可用渠道」「模型不可用」「密钥用不了」：返回用户分组、可用分组、各密钥的分组与模型限制，并在提供模型名时判断能否调用。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"model":{"type":"string","maxLength":128,"description":"要排查的模型名；省略则只返回分组与密钥概况"},"limit":{"type":"integer","minimum":1,"maximum":10,"default":5}},"additionalProperties":false}`),
		Execute:     executeDiagnoseAccess,
	},
	{
		Name:        "recent_request_errors",
		Description: "查询当前用户最近 7 天的失败请求（错误日志），用于定位报错原因。上游主机名和 IP 会被隐藏。返回的 hints 是站内可执行的处理建议，答复时优先采用，不要照搬日志里的内部接口路径。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"model":{"type":"string","maxLength":128,"description":"只看某个模型；省略则看全部"},"limit":{"type":"integer","minimum":1,"maximum":10,"default":5}},"additionalProperties":false}`),
		Execute:     executeRecentRequestErrors,
	},
	{
		Name:        "lookup_payment_order",
		Description: "查询当前用户自己的充值订单状态。可按订单号查，也可列出最近订单。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"trade_no":{"type":"string","maxLength":128,"description":"充值订单号；省略则列出最近订单"},"limit":{"type":"integer","minimum":1,"maximum":10,"default":5}},"additionalProperties":false}`),
		Execute:     executeLookupPaymentOrder,
	},
}

var writeSpecs = []ToolSpec{
	{
		Name:        "propose_create_api_key",
		Description: "为用户提议创建一个新的 API 密钥。只会生成待确认操作，必须由用户在界面上点击确认后才会真正创建。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":50},"expired_days":{"type":["integer","null"],"minimum":1,"maximum":3650,"description":"多少天后过期；null 表示永不过期"}},"required":["name"],"additionalProperties":false}`),
		Write:       true,
		Execute:     executeProposeCreateKey,
	},
}

// supportSpecs lets the model hand a question to the operator on its own, so a
// user can simply tell the assistant what is wrong instead of hunting for the
// rating row. They are not write actions: nothing on the account changes, the
// ticket only becomes visible to the site owner.
var supportSpecs = []ToolSpec{
	{
		Name:        "request_human_support",
		Description: "把用户的问题转交给站长人工处理。当用户要求找人工/客服、想反馈建议或问题、充值或订单异常，或你确实无法解决时调用。调用后用户会进入转人工等待状态，此后助手回答会暂时固定为已转人工；告诉用户问题已转交，不要说处理时限。",
		Parameters:  json.RawMessage(`{"type":"object","properties":{"question":{"type":"string","minLength":1,"maxLength":2000,"description":"转交给站长的问题摘要：用户描述的现象、涉及的单号或模型、已尝试过的操作"}},"required":["question"],"additionalProperties":false}`),
		Execute:     executeRequestHumanSupport,
	},
}

// activeSpecs is the single source of truth for both the advertised tool list
// and tool execution, so a model can never call a tool it was not offered.
func activeSpecs(cfg assistant_setting.AssistantSetting) []ToolSpec {
	specs := append([]ToolSpec{}, readOnlySpecs...)
	if cfg.SupportEnabled {
		specs = append(specs, supportSpecs...)
	}
	if cfg.AllowWriteActions {
		specs = append(specs, writeSpecs...)
	}
	return specs
}

// ToolSpecs returns the tool definitions offered to the model. Tools whose
// gate is closed disappear entirely.
func ToolSpecs(cfg assistant_setting.AssistantSetting) []dto.ToolCallRequest {
	specs := activeSpecs(cfg)
	out := make([]dto.ToolCallRequest, 0, len(specs))
	for _, spec := range specs {
		out = append(out, dto.ToolCallRequest{
			Type: "function",
			Function: dto.FunctionRequest{
				Name:        spec.Name,
				Description: spec.Description,
				Parameters:  spec.Parameters,
			},
		})
	}
	return out
}

func LookupTool(cfg assistant_setting.AssistantSetting, name string) (ToolSpec, bool) {
	for _, spec := range activeSpecs(cfg) {
		if spec.Name == name {
			return spec, true
		}
	}
	return ToolSpec{}, false
}

func decodeArgs(raw string, out any) error {
	// Decode through the host codec, then enforce the same closed schema as
	// the tool definition. Never echo decoder errors or unknown field names:
	// they can contain a pasted credential.
	var fields map[string]common.RawMessage
	if err := common.Unmarshal([]byte(raw), &fields); err != nil || fields == nil {
		return toolErrorf("invalid arguments")
	}
	allowed := make(map[string]bool)
	typ := reflect.TypeOf(out).Elem()
	for i := range typ.NumField() {
		field := typ.Field(i)
		if !field.IsExported() {
			continue
		}
		name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
		if name == "" {
			name = field.Name
		}
		allowed[name] = true
	}
	for name := range fields {
		if !allowed[name] {
			return toolErrorf("invalid arguments")
		}
	}
	if err := common.Unmarshal([]byte(raw), out); err != nil {
		return toolErrorf("invalid arguments")
	}
	return nil
}

func okData(data any) map[string]any {
	return map[string]any{"ok": true, "data": data}
}

func executeGetBalance(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	var args struct{}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	quota, err := model.GetUserQuota(env.UserID, true)
	if err != nil {
		return ToolResult{}, toolErrorf("查询余额失败，请稍后再试")
	}
	used, err := model.GetUserUsedQuota(env.UserID)
	if err != nil {
		return ToolResult{}, toolErrorf("查询用量失败，请稍后再试")
	}
	return ToolResult{ModelContent: okData(map[string]any{
		"balance":      logger.FormatQuota(quota),
		"used":         logger.FormatQuota(used),
		"balance_note": "这是当前账户的可用额度",
	})}, nil
}

func executeListKeys(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	var args struct {
		Limit int `json:"limit"`
	}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	if args.Limit <= 0 {
		args.Limit = 10
	}
	if args.Limit > 20 {
		args.Limit = 20
	}
	total, err := model.CountUserTokens(env.UserID)
	if err != nil {
		return ToolResult{}, toolErrorf("查询密钥失败，请稍后再试")
	}
	tokens, err := model.GetAllUserTokens(env.UserID, 0, args.Limit)
	if err != nil {
		return ToolResult{}, toolErrorf("查询密钥失败，请稍后再试")
	}
	keys := make([]map[string]any, 0, len(tokens))
	for _, token := range tokens {
		keys = append(keys, map[string]any{
			"id":              token.Id,
			"name":            Sanitize(token.Name),
			"masked_key":      model.MaskTokenKey(token.Key),
			"status":          token.Status,
			"status_text":     tokenStatusText(token.Status),
			"unlimited_quota": token.UnlimitedQuota,
			"remain_quota":    logger.FormatQuota(token.RemainQuota),
			"created_time":    token.CreatedTime,
			"expired_time":    token.ExpiredTime,
		})
	}
	return ToolResult{ModelContent: okData(map[string]any{
		"total": total,
		"keys":  keys,
		"note":  "只能看到掩码。完整密钥请在控制台的 API 密钥页面查看。",
	})}, nil
}

func tokenStatusText(status int) string {
	switch status {
	case common.TokenStatusEnabled:
		return "enabled"
	case common.TokenStatusDisabled:
		return "disabled"
	case common.TokenStatusExpired:
		return "expired"
	case common.TokenStatusExhausted:
		return "exhausted"
	default:
		return "unknown"
	}
}

func executeGetPrice(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	var args struct {
		Model string `json:"model"`
		Group string `json:"group"`
		Limit int    `json:"limit"`
	}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	args.Model = strings.TrimSpace(args.Model)
	if normalizePricingModelName(args.Model) == "" || len([]rune(args.Model)) > 128 {
		return ToolResult{}, toolErrorf("请提供模型名")
	}
	if args.Limit <= 0 {
		args.Limit = 5
	}
	if args.Limit > 10 {
		args.Limit = 10
	}
	args.Group = strings.TrimSpace(args.Group)
	if len([]rune(args.Group)) > 128 {
		return ToolResult{}, toolErrorf("分组名过长")
	}
	user, err := model.GetUserCache(env.UserID)
	if err != nil || user == nil || user.Group == "" {
		return ToolResult{}, toolErrorf("暂时无法确认你的可用分组，请稍后再查价格")
	}
	groups := make([]string, 0)
	if args.Group != "" {
		if !service.IsUserSelectableGroup(user.Group, args.Group) {
			return ToolResult{}, toolErrorf("你当前不能选择这个分组，请使用控制台中可用的分组")
		}
		groups = append(groups, args.Group)
	} else {
		for group := range service.GetUserUsableGroups(user.Group) {
			if group != user.Group && service.IsUserSelectableGroup(user.Group, group) {
				groups = append(groups, group)
			}
		}
		slices.Sort(groups)
		if service.IsUserSelectableGroup(user.Group, user.Group) {
			groups = append([]string{user.Group}, groups...)
		}
	}
	prices, hasMore, closeMatch := matchPricing(args.Model, user.Group, groups, args.Limit)
	if len(prices) == 0 {
		content := map[string]any{
			"ok":      false,
			"error":   "model_not_found",
			"message": "所查询的可用分组中没有这个模型，或模型名不匹配；可到模型广场核对模型名和分组",
		}
		// Buttons are limited, so a typo should still lead somewhere: offer the
		// closest real names instead of leaving the user to guess.
		if candidates := similarPricingModelNames(args.Model, groups, 5); len(candidates) > 0 {
			content["candidates"] = candidates
			content["message"] = "所查询的可用分组中没有这个模型；candidates 是名称接近的可用模型，确认后再查价格，不要直接当成同一个型号"
		}
		return ToolResult{ModelContent: content}, nil
	}
	data := map[string]any{
		"user_group": user.Group,
		"group":      args.Group,
		"items":      prices,
		"has_more":   hasMore,
		"note":       "这是本站向用户收取的价格。使用哪个分组的密钥，就按该分组计费；自动分组以实际执行的分组为准。各条报价的计费单位不同，不能混用；has_more=true 时可指定分组继续查询。动态价格以价格页完整规则为准。",
	}
	if closeMatch {
		// The name differed only by the "v" spelling marker, so the quote is for
		// the same version. Say the real name instead of silently swapping it.
		data["name_match"] = "spelling"
		data["requested_model"] = args.Model
		data["note"] = "用户写的模型名与本站名称只差写法（例如 elevenflash2.5 对应 eleven-flash-v2.5），已按本站实际名称查询；回答时请写出实际名称和价格。"
	}
	return ToolResult{ModelContent: okData(data)}, nil
}

func userGroup(userID int) string {
	cache, err := model.GetUserCache(userID)
	if err == nil && cache != nil && cache.Group != "" {
		return cache.Group
	}
	return "default"
}

// normalizePricingModelName tolerates how a model label is written, without
// changing version punctuation or digits: 3.8, 3.80, and 38 remain distinct.
func normalizePricingModelName(name string) string {
	return strings.Map(func(r rune) rune {
		if r == '-' || r == '_' || unicode.IsSpace(r) {
			return -1
		}
		return r
	}, strings.ToLower(name))
}

// pricingModelFragmentMatches allows family searches, but cannot promote a
// numeric fragment to another version (for example Image 2 to 2.5 or 20).
func pricingModelFragmentMatches(name, fragment string) bool {
	if fragment == "" {
		return false
	}
	for offset := 0; offset < len(name); {
		index := strings.Index(name[offset:], fragment)
		if index < 0 {
			return false
		}
		index += offset
		end := index + len(fragment)
		valid := true
		if fragment[0] >= '0' && fragment[0] <= '9' && index > 0 {
			before := name[index-1]
			valid = before != '.' && (before < '0' || before > '9')
		}
		if last := fragment[len(fragment)-1]; last >= '0' && last <= '9' && end < len(name) {
			after := name[end]
			if after >= '0' && after <= '9' || after == '.' && end+1 < len(name) && name[end+1] >= '0' && name[end+1] <= '9' {
				valid = false
			}
		}
		if valid {
			return true
		}
		offset = index + 1
	}
	return false
}

// normalizePricingModelNameLoose also drops the "v" marker in labels such as
// eleven-flash-v2.5, because users routinely type elevenflash2.5. It is only
// used to offer the same version back, never to substitute another version.
func normalizePricingModelNameLoose(name string) string {
	canonical := []rune(normalizePricingModelName(name))
	var builder strings.Builder
	for index, char := range canonical {
		if char == 'v' && index+1 < len(canonical) && canonical[index+1] >= '0' && canonical[index+1] <= '9' {
			continue
		}
		builder.WriteRune(char)
	}
	return builder.String()
}

// similarPricingModelNames lists real model names that share a short prefix with
// what the user typed, so a typo can be corrected instead of dead-ending.
func similarPricingModelNames(query string, groups []string, limit int) []string {
	loose := normalizePricingModelNameLoose(query)
	if len(loose) < 3 {
		return nil
	}
	prefix := loose[:3]
	seen := map[string]bool{}
	out := make([]string, 0, limit)
	for _, item := range model.ApplyGroupBillingAliases(model.GetPricing()) {
		if !slices.ContainsFunc(groups, func(group string) bool { return containsGroup(item.EnableGroup, group) }) {
			continue
		}
		if seen[item.ModelName] || !strings.HasPrefix(normalizePricingModelNameLoose(item.ModelName), prefix) {
			continue
		}
		seen[item.ModelName] = true
		out = append(out, item.ModelName)
		if len(out) == limit {
			break
		}
	}
	slices.Sort(out)
	return out
}

func matchPricing(query, userGroup string, groups []string, limit int) ([]map[string]any, bool, bool) {
	// Match the public price page, including its per-group billing identities,
	// without exposing those internal aliases or mutating the shared cache.
	all := model.ApplyGroupBillingAliases(model.GetPricing())
	canonicalQuery := normalizePricingModelName(query)
	looseQuery := normalizePricingModelNameLoose(query)
	var literal, canonical, partial, spelling []model.Pricing
	for _, item := range all {
		if !slices.ContainsFunc(groups, func(group string) bool { return containsGroup(item.EnableGroup, group) }) {
			continue
		}
		if strings.EqualFold(item.ModelName, query) {
			literal = append(literal, item)
			continue
		}
		name := normalizePricingModelName(item.ModelName)
		if name == canonicalQuery {
			canonical = append(canonical, item)
		} else if pricingModelFragmentMatches(name, canonicalQuery) {
			partial = append(partial, item)
		} else if looseQuery != "" && normalizePricingModelNameLoose(item.ModelName) == looseQuery {
			spelling = append(spelling, item)
		}
	}
	// Exact labels take precedence over suggestions: a request for one known
	// model should show its groups, not a list of other model versions.
	matches := literal
	if len(matches) == 0 {
		matches = canonical
	}
	if len(matches) == 0 {
		matches = partial
	}
	closeMatch := false
	if len(matches) == 0 && len(spelling) > 0 {
		matches, closeMatch = spelling, true
	}
	slices.SortFunc(matches, func(left, right model.Pricing) int {
		return strings.Compare(left.ModelName, right.ModelName)
	})

	out := make([]map[string]any, 0, limit)
	for _, item := range matches {
		for _, group := range groups {
			if !containsGroup(item.EnableGroup, group) {
				continue
			}
			if len(out) == limit {
				return out, true, closeMatch
			}
			price := item
			if override, ok := item.GroupPricing[group]; ok {
				price.QuotaType = override.QuotaType
				price.ModelPrice = override.ModelPrice
				price.ModelRatio = override.ModelRatio
				price.CompletionRatio = override.CompletionRatio
			}
			entry := map[string]any{"model": item.ModelName, "group": group}
			// Resolve the same group-specific billing identity as the relay's
			// applyGroupBillingAlias before deciding whether a quote is static.
			// The identity and expression remain internal, never tool output.
			billingModel := item.ModelName
			if alias, ok := ratio_setting.GetGroupBillingAlias(group, billingModel); ok {
				billingModel = alias
			}
			expressionBilling := billing_setting.GetBillingMode(billingModel) == billing_setting.BillingModeTieredExpr
			if expressionBilling || len(price.BillingPluginVariants) > 0 {
				entry["billing"] = "dynamic"
				entry["note"] = "价格随用量或模型供应方案变化，请到价格页查看完整规则；不要推测固定单价。"
				if expressionBilling {
					if expression, ok := billing_setting.GetBillingExpr(billingModel); !ok || strings.TrimSpace(expression) == "" {
						entry["billing"] = "unconfigured"
						entry["note"] = "当前分组的计费规则尚未完整配置，请到价格页核对或联系人工；不能确认固定单价。"
					}
				}
				out = append(out, entry)
				continue
			}
			groupRatio := service.GetUserGroupRatio(userGroup, group)
			switch price.QuotaType {
			case 1:
				quota := price.ModelPrice * float64(common.QuotaPerUnit) * groupRatio
				if common.IsImageOnlyModel(price.ModelName) {
					entry["billing"] = "per_image"
					entry["image_price"] = logger.FormatQuota(common.QuotaFromFloat(quota))
				} else {
					entry["billing"] = "per_request"
					entry["request_price"] = logger.FormatQuota(common.QuotaFromFloat(quota))
				}
			case 0:
				name := strings.ToLower(price.ModelName)
				// Only the site's ElevenLabs family has a known character-unit
				// contract by name. Other speech aliases may map to either a
				// tokenizer or a character counter; do not infer their unit.
				characterBased := strings.HasPrefix(name, "eleven-") || strings.HasPrefix(name, "eleven_")
				outputAudioFree := characterBased
				audioOnly := model.IsAudioOnlyModel(name, price.Tags)
				if audioOnly {
					for statement := range strings.FieldsFuncSeq(price.Description, func(r rune) bool { return strings.ContainsRune(".。；;\n", r) }) {
						statement = strings.TrimSpace(statement)
						if strings.HasPrefix(statement, "按输入字符计费") || strings.HasPrefix(statement, "按输入文本的 Unicode 码点计费") {
							characterBased = true
						}
						if strings.HasPrefix(statement, "输出音频不另收费") {
							outputAudioFree = true
						}
					}
				}
				if characterBased {
					quota := 1000 * price.ModelRatio * groupRatio
					entry["billing"] = "per_character"
					entry["input_per_1k_characters"] = logger.FormatQuota(common.QuotaFromFloat(quota))
					entry["note"] = "每 1000 个输入 Unicode 字符的价格，空格、换行和标点也计入。"
					if outputAudioFree {
						entry["note"] = entry["note"].(string) + "输出音频不另收费。"
					}
				} else if audioOnly {
					entry["billing"] = "unit_uncertain"
					entry["note"] = "仅凭当前模型名称和价格配置无法确认语音计费单位，请到价格页核对或联系人工；不要猜测是 token 还是字符单价。"
				} else {
					inputQuota := 1_000_000 * price.ModelRatio * groupRatio
					entry["billing"] = "per_token"
					entry["input_per_1m"] = logger.FormatQuota(common.QuotaFromFloat(inputQuota))
					entry["output_per_1m"] = logger.FormatQuota(common.QuotaFromFloat(inputQuota * price.CompletionRatio))
				}
			default:
				entry["billing"] = "unconfigured"
				entry["note"] = "暂时无法确认计费规则，请到价格页核对。"
			}
			out = append(out, entry)
		}
	}
	return out, false, closeMatch
}

func containsGroup(groups []string, group string) bool {
	for _, item := range groups {
		if item == group {
			return true
		}
	}
	return false
}

func executeCallExample(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	var args struct {
		Model    string `json:"model"`
		Language string `json:"language"`
	}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	args.Model = strings.TrimSpace(args.Model)
	if args.Model == "" || len([]rune(args.Model)) > 128 {
		return ToolResult{}, toolErrorf("请提供模型名")
	}
	if args.Language == "" {
		args.Language = "curl"
	}
	base := strings.TrimRight(env.BaseURL, "/")
	if base == "" {
		base = "https://your-site.example"
	}
	imageOnly := common.IsImageOnlyModel(args.Model)
	imageModel := strings.ToLower(args.Model)
	if separator := strings.LastIndexByte(imageModel, '/'); separator >= 0 {
		imageModel = imageModel[separator+1:]
	}
	// These models require a reference image in the built-in image protocol.
	imageEdit := imageModel == "qwen-image-edit" || strings.HasPrefix(imageModel, "qwen-image-edit-") || imageModel == "wan2.6-image"
	endpoint := base + "/v1/chat/completions"
	if imageEdit {
		endpoint = base + "/v1/images/edits"
	} else if imageOnly {
		endpoint = base + "/v1/images/generations"
	}

	var code string
	switch args.Language {
	case "python":
		if imageEdit {
			code = fmt.Sprintf(`from openai import OpenAI

client = OpenAI(base_url=%q, api_key="sk-YOUR-KEY")
with open("input.png", "rb") as image:
    resp = client.images.edit(
        model=%q,
        image=image,
        prompt="Turn the image into a watercolor painting.",
        n=1,
    )
print(resp.data[0].url or resp.data[0].b64_json)`, base+"/v1", args.Model)
		} else if imageOnly {
			code = fmt.Sprintf(`from openai import OpenAI

client = OpenAI(base_url=%q, api_key="sk-YOUR-KEY")
resp = client.images.generate(
    model=%q,
    prompt="A small house beside a lake, watercolor painting.",
    n=1,
)
print(resp.data[0].url or resp.data[0].b64_json)`, base+"/v1", args.Model)
		} else {
			code = fmt.Sprintf(`from openai import OpenAI

client = OpenAI(base_url=%q, api_key="sk-YOUR-KEY")
resp = client.chat.completions.create(
    model=%q,
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)`, base+"/v1", args.Model)
		}
	case "node":
		if imageEdit {
			code = fmt.Sprintf(`import OpenAI from "openai"
import { createReadStream } from "node:fs"

const client = new OpenAI({ baseURL: %q, apiKey: "sk-YOUR-KEY" })
const resp = await client.images.edit({
  model: %q,
  image: createReadStream("input.png"),
  prompt: "Turn the image into a watercolor painting.",
  n: 1,
})
console.log(resp.data[0].url ?? resp.data[0].b64_json)`, base+"/v1", args.Model)
		} else if imageOnly {
			code = fmt.Sprintf(`import OpenAI from "openai"

const client = new OpenAI({ baseURL: %q, apiKey: "sk-YOUR-KEY" })
const resp = await client.images.generate({
  model: %q,
  prompt: "A small house beside a lake, watercolor painting.",
  n: 1,
})
console.log(resp.data[0].url ?? resp.data[0].b64_json)`, base+"/v1", args.Model)
		} else {
			code = fmt.Sprintf(`import OpenAI from "openai"

const client = new OpenAI({ baseURL: %q, apiKey: "sk-YOUR-KEY" })
const resp = await client.chat.completions.create({
  model: %q,
  messages: [{ role: "user", content: "你好" }],
})
console.log(resp.choices[0].message.content)`, base+"/v1", args.Model)
		}
	default:
		if args.Language != "curl" {
			return ToolResult{}, toolErrorf("unsupported language")
		}
		if imageEdit {
			code = fmt.Sprintf(`curl '%s' \
  -H "Authorization: Bearer sk-YOUR-KEY" \
  --form-string 'model=%s' \
  --form-string 'prompt=Turn the image into a watercolor painting.' \
  --form-string 'n=1' \
  -F 'image=@input.png'`, strings.ReplaceAll(endpoint, "'", "'\"'\"'"), strings.ReplaceAll(args.Model, "'", "'\"'\"'"))
			break
		}
		payload := map[string]any{
			"model":    args.Model,
			"messages": []map[string]string{{"role": "user", "content": "你好"}},
		}
		if imageOnly {
			payload = map[string]any{
				"model":  args.Model,
				"prompt": "A small house beside a lake, watercolor painting.",
				"n":      1,
			}
		}
		body, err := common.Marshal(payload)
		if err != nil {
			return ToolResult{}, toolErrorf("invalid arguments")
		}
		// Quote both the endpoint and JSON as shell words, including apostrophes
		// in user-supplied model names.
		code = fmt.Sprintf(`curl '%s' \
  -H "Authorization: Bearer sk-YOUR-KEY" \
  -H "Content-Type: application/json" \
  -d '%s'`, strings.ReplaceAll(endpoint, "'", "'\"'\"'"), strings.ReplaceAll(string(body), "'", "'\"'\"'"))
	}
	note := "把 sk-YOUR-KEY 换成你自己的 API 密钥；不要在聊天里粘贴真实密钥。"
	if imageEdit {
		note += " 这个模型需要输入图片，请把 input.png 换成你要编辑的图片文件路径；结果可能包含 url 或 b64_json。"
	} else if imageOnly {
		note += " 生图结果可能包含 url 或 b64_json；修改已有图片请使用 /v1/images/edits 并按接口要求上传图片。"
	}
	return ToolResult{ModelContent: okData(map[string]any{
		"model":    args.Model,
		"endpoint": endpoint,
		"base_url": base,
		"language": args.Language,
		"code":     code,
		"note":     note,
	})}, nil
}

func executeRequestHumanSupport(ctx context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	if !env.Cfg.SupportEnabled {
		return ToolResult{}, toolErrorf("当前未开启人工客服，请引导用户在站内提工单")
	}
	var args struct {
		Question string `json:"question"`
	}
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	question := SanitizeSupportText(args.Question, MaxTicketQuestionRunes)
	if question == "" {
		return ToolResult{}, toolErrorf("请先总结用户的问题再转交")
	}
	allowed, err := AcquireSupportAction(ctx, env.UserID, "ticket", SupportTicketDailyLimit)
	if err != nil {
		return ToolResult{}, toolErrorf("转人工暂时不可用，请稍后再试")
	}
	if !allowed {
		return ToolResult{}, toolErrorf("今天的转人工次数已用完，请让用户明天再试或直接在站内留言")
	}
	result, err := OpenSupportTicket(ctx, SupportTicketInput{
		UserID:          env.UserID,
		Question:        question,
		CooldownMinutes: env.Cfg.SupportCooldownMinutes,
	})
	if err != nil {
		return ToolResult{}, toolErrorf("转人工暂时不可用，请稍后再试")
	}
	return ToolResult{
		ModelContent: okData(map[string]any{
			"status":    "transferred",
			"ticket_id": result.TicketID,
			"note":      "问题已转给站长。告诉用户已收到、站长会尽快查看；不要承诺处理时限。",
		}),
		Support: &result,
	}, nil
}

func executeProposeCreateKey(_ context.Context, env toolEnv, raw json.RawMessage) (ToolResult, error) {
	if !env.Cfg.AllowWriteActions {
		return ToolResult{}, toolErrorf("当前不允许自动创建密钥，请引导用户到 API 密钥页面手动创建")
	}
	var args CreateKeyPayload
	if err := decodeArgs(string(raw), &args); err != nil {
		return ToolResult{}, err
	}
	args.Name = strings.TrimSpace(args.Name)
	if args.Name == "" {
		return ToolResult{}, toolErrorf("请提供一个密钥名称")
	}
	if len([]rune(args.Name)) > 50 {
		return ToolResult{}, toolErrorf("密钥名称最多 50 个字符")
	}
	if args.ExpiredDays != nil && (*args.ExpiredDays < 1 || *args.ExpiredDays > 3650) {
		return ToolResult{}, toolErrorf("过期天数需在 1 到 3650 之间")
	}

	count, err := model.CountUserTokens(env.UserID)
	if err != nil {
		return ToolResult{}, toolErrorf("暂时无法创建密钥，请稍后再试")
	}
	if int(count) >= operation_setting.GetMaxUserTokens() {
		return ToolResult{}, toolErrorf("你的密钥数量已达上限，请在控制台删除不用的密钥")
	}

	nonceBytes := make([]byte, 32)
	if _, err := rand.Read(nonceBytes); err != nil {
		return ToolResult{}, toolErrorf("暂时无法创建密钥，请稍后再试")
	}
	nonce := base64.RawURLEncoding.EncodeToString(nonceBytes)
	hash := sha256.Sum256([]byte(nonce))

	payload, err := common.Marshal(args)
	if err != nil {
		return ToolResult{}, toolErrorf("暂时无法创建密钥，请稍后再试")
	}
	now := time.Now()
	expiresAt := now.Add(time.Duration(env.Cfg.ConfirmTTLSeconds) * time.Second)
	action := &model.AssistantPendingAction{
		Id:        uuid.NewString(),
		UserId:    env.UserID,
		Kind:      model.AssistantActionKindCreateAPIKey,
		Payload:   string(payload),
		NonceHash: hex.EncodeToString(hash[:]),
		Status:    model.AssistantActionStatusPending,
		ExpiresAt: expiresAt.Unix(),
		CreatedAt: now.Unix(),
	}
	if err := model.CreateAssistantPendingAction(action); err != nil {
		return ToolResult{}, toolErrorf("暂时无法创建密钥，请稍后再试")
	}

	summary := map[string]any{
		"kind":            model.AssistantActionKindCreateAPIKey,
		"name":            args.Name,
		"unlimited_quota": true,
		"expired_days":    args.ExpiredDays,
	}
	return ToolResult{
		ModelContent: okData(map[string]any{
			"status":     "pending_confirmation",
			"action_id":  action.Id,
			"summary":    summary,
			"expires_at": action.ExpiresAt,
			"note":       "已生成待确认操作，必须由用户点击确认后才会创建。",
		}),
		Pending: &PendingProposal{
			ActionID:  action.Id,
			Nonce:     nonce,
			Kind:      model.AssistantActionKindCreateAPIKey,
			Summary:   summary,
			ExpiresAt: action.ExpiresAt,
		},
	}, nil
}

// ParseCreateKeyPayload decodes a stored pending-action payload.
func ParseCreateKeyPayload(payload string) (CreateKeyPayload, error) {
	var out CreateKeyPayload
	if err := decodeArgs(payload, &out); err != nil {
		return out, err
	}
	out.Name = strings.TrimSpace(out.Name)
	if out.Name == "" || len([]rune(out.Name)) > 50 ||
		(out.ExpiredDays != nil && (*out.ExpiredDays < 1 || *out.ExpiredDays > 3650)) {
		return out, toolErrorf("invalid arguments")
	}
	return out, nil
}
