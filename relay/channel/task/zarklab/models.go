package zarklab

import "strings"

// Zark 底层聚合了多家的生成模型。zark_ai 的参数表里没有模型字段，
// 但它是自然语言 agent——实测在 prompt 前面点名模型可以改变实际选用
// （默认 gpt-image → 指定 nano-banana-pro 后返回的 media_items[].model 确实变了）。
//
// 这是「软指定」：靠 agent 配合，不是硬参数。所以 DoResponse 会拿实际
// 产出模型和请求的做比对，不一致只记日志、不拦截——图已经生成也已经计费，
// 丢掉它对调用方更糟。
//
// 对外暴露成独立模型名，现成客户端里就是一个下拉框。
var imageModels = map[string]string{
	"zark-image-gpt-image":         "gpt-image",
	"zark-image-nano-banana-pro":   "nano-banana-pro",
	"zark-image-nano-banana-2":     "nano-banana-2",
	"zark-image-nano-banana-2-lite": "nano-banana-2-lite",
	"zark-image-nano-banana-lite":  "nano-banana-lite",
	"zark-image-kling-image":       "kling-image",
}

var videoModels = map[string]string{
	"zark-video-veo-3-1":         "veo_3_1",
	"zark-video-kling-o3":        "kling_o3",
	"zark-video-seedance-2":      "seedance_2",
	"zark-video-omni":            "omni",
	"zark-video-happy-horse-i2v": "happy_horse_i2v",
}

// upstreamModelFor 把对外模型名翻译成上游模型标识。
// 第二个返回值为 false 表示这不是一个「指定模型」的名字。
func upstreamModelFor(name string) (string, bool) {
	if m, ok := imageModels[name]; ok {
		return m, true
	}
	if m, ok := videoModels[name]; ok {
		return m, true
	}
	return "", false
}

// modelDirective 生成注入到 prompt 前的模型指令。
func modelDirective(upstream string) string {
	return "Use the " + upstream + " model. "
}

// FreeformModelNames 返回全部不绑定 preset 的模型名，
// 含通用名与各个指定模型名。
func FreeformModelNames() []string {
	names := []string{FreeformImageModel, FreeformVideoModel}
	for n := range imageModels {
		names = append(names, n)
	}
	for n := range videoModels {
		names = append(names, n)
	}
	return names
}

// isFreeformModel 判断该模型名是否走 zark_ai 自由生成路径
// （而不是 run_preset）。
func isFreeformModel(name string) bool {
	if name == "" || name == FreeformImageModel || name == FreeformVideoModel {
		return true
	}
	_, ok := upstreamModelFor(name)
	return ok
}

// modelMatches 比对上游实际使用的模型与请求指定的模型。
// 上游返回的标识可能带版本后缀，所以用前缀而非全等。
func modelMatches(requested, actual string) bool {
	if requested == "" || actual == "" {
		return true
	}
	return strings.HasPrefix(actual, requested) || strings.HasPrefix(requested, actual)
}
