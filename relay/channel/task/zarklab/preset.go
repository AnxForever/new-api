package zarklab

import (
	"fmt"
	"sync"
)

// presetContract 是 get_preset 返回的公开契约。
// 每个 preset 的提示词字段名都不一样（comic_prompt / hero_shot_prompt /
// character_sheet_prompt ...），所以提交前必须先取契约才知道 prompt 往哪塞。
type presetContract struct {
	ID             string        `json:"id"`
	OutputType     string        `json:"output_type"`
	Inputs         []presetInput `json:"inputs"`
	Params         []presetParam `json:"params"`
	DefaultCredits float64       `json:"default_credits"`
}

type presetInput struct {
	ID        string `json:"id"`
	MediaType string `json:"media_type"`
	Min       int    `json:"min"`
	Max       int    `json:"max"`
}

type presetParam struct {
	ID       string   `json:"id"`
	Type     string   `json:"type"`
	Required bool     `json:"required"`
	Default  any      `json:"default"`
	Values   []string `json:"values"`
}

// PromptField 返回该 preset 用来承载提示词的参数名。
// 优先选必填的 text 参数；没有必填的就退回第一个 text 参数
// （例如 painterly_* 系列的 scene_direction 是可选的）。
func (p *presetContract) PromptField() string {
	var firstText string
	for _, param := range p.Params {
		if param.Type != "text" {
			continue
		}
		if param.Required {
			return param.ID
		}
		if firstText == "" {
			firstText = param.ID
		}
	}
	return firstText
}

// RequiredFileCount 是该 preset 至少需要的上传文件数。
// 大于 0 表示它不能只靠提示词跑通。
func (p *presetContract) RequiredFileCount() int {
	total := 0
	for _, in := range p.Inputs {
		total += in.Min
	}
	return total
}

// DefaultParams 填充必填且带默认值的非文本参数（如 image_quality: medium）。
// 上游对这些参数不给默认值就会拒绝提交。
func (p *presetContract) DefaultParams() map[string]any {
	params := make(map[string]any)
	for _, param := range p.Params {
		if param.Type == "text" || !param.Required || param.Default == nil {
			continue
		}
		params[param.ID] = param.Default
	}
	return params
}

// presetCache 按 preset ID 缓存契约。契约是账号无关的公开数据，
// 且在一次进程生命周期内基本不变，所以不设过期，只在缺失时回源。
type presetCache struct {
	mu    sync.RWMutex
	items map[string]*presetContract
}

var contracts = &presetCache{items: make(map[string]*presetContract)}

func (c *presetCache) get(id string) (*presetContract, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	v, ok := c.items[id]
	return v, ok
}

func (c *presetCache) put(id string, v *presetContract) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.items[id] = v
}

// loadPresetContract 取契约，命中缓存则不走网络。
func loadPresetContract(baseURL, key, proxy, presetID string) (*presetContract, error) {
	if v, ok := contracts.get(presetID); ok {
		return v, nil
	}
	var v presetContract
	if err := callTool(baseURL, key, proxy, "get_preset",
		map[string]any{"presetId": presetID}, &v); err != nil {
		return nil, fmt.Errorf("load preset %q contract failed: %w", presetID, err)
	}
	if v.ID == "" {
		v.ID = presetID
	}
	contracts.put(presetID, &v)
	return &v, nil
}
