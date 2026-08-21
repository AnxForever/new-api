package service

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/setting/upstream_health_setting"

	"github.com/tidwall/gjson"
)

// 健康度状态取值。上游 slot_status 自带 status 字段，但它并不适合直接渲染：
// 实测同一个分组里 total_requests=0 的空槽和 success_rate=100 的满分槽会返回
// 同一个值（blue）。因此这里一律按请求数与成功率重新判定，保证徽章、色条和
// 页面图例三者口径一致。
const (
	HealthStatusGreen  = "green" // 健康
	HealthStatusYellow = "yellow"
	HealthStatusRed    = "red"
	HealthStatusEmpty  = "empty" // 窗口内没有请求
)

const (
	healthyRateThreshold  = 85
	degradedRateThreshold = 50
)

// HealthSlot 是统计窗口内的一个时间槽（上游按 window/48 切分，24h 即 30 分钟一格）。
type HealthSlot struct {
	Slot          int     `json:"slot"`
	StartTime     int64   `json:"start_time"`
	EndTime       int64   `json:"end_time"`
	TotalRequests int64   `json:"total_requests"`
	SuccessCount  int64   `json:"success_count"`
	SuccessRate   float64 `json:"success_rate"`
	Status        string  `json:"status"`
}

// ModelHealth 单个模型在面板上的健康度快照。
type ModelHealth struct {
	Model         string       `json:"model"`
	DisplayName   string       `json:"display_name"`
	Status        string       `json:"status"`
	SuccessRate   float64      `json:"success_rate"`
	TotalRequests int64        `json:"total_requests"`
	SuccessCount  int64        `json:"success_count"`
	Slots         []HealthSlot `json:"slots"`
}

// UpstreamHealthSnapshot 一个分组一次同步得到的模型健康度快照。
type UpstreamHealthSnapshot struct {
	// Group 是上游分组名，属于供应商信息，只在管理端返回。
	Group string `json:"group"`
	// Alias 是对外展示名，公开页只用这个。
	Alias    string        `json:"alias"`
	Window   string        `json:"window"`
	SyncedAt int64         `json:"synced_at"`
	Models   []ModelHealth `json:"models"`
}

var (
	upstreamHealthMu            sync.RWMutex
	upstreamHealthSnapshots     []UpstreamHealthSnapshot
	upstreamHealthLastErr       string
	upstreamHealthSession       string
	upstreamHealthSessionExpire time.Time
	upstreamHealthClient        = &http.Client{Timeout: 20 * time.Second}
)

// GetUpstreamHealthSnapshots 返回最近一次同步的全部分组快照与错误信息。
func GetUpstreamHealthSnapshots() ([]UpstreamHealthSnapshot, string) {
	upstreamHealthMu.RLock()
	defer upstreamHealthMu.RUnlock()
	return upstreamHealthSnapshots, upstreamHealthLastErr
}

// StartUpstreamHealthSync 启动模型健康度后台同步循环。
func StartUpstreamHealthSync(frequency time.Duration) {
	go func() {
		for {
			syncUpstreamHealthOnce()
			interval := time.Duration(upstream_health_setting.GetUpstreamHealthSetting().SyncIntervalMinute) * time.Minute
			if interval < time.Minute {
				interval = time.Minute
			}
			if interval < frequency {
				interval = frequency
			}
			time.Sleep(interval)
		}
	}()
}

func syncUpstreamHealthOnce() {
	cfg := upstream_health_setting.GetUpstreamHealthSetting()
	if !cfg.Enabled {
		return
	}
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if baseURL == "" || strings.TrimSpace(cfg.Username) == "" || strings.TrimSpace(cfg.Password) == "" {
		setUpstreamHealthError("upstream health setting 未配置完整 (base_url/username/password)")
		return
	}
	groups := cfg.ResolveGroups()
	if len(groups) == 0 {
		setUpstreamHealthError("upstream health setting 未配置任何分组 (groups/group)")
		return
	}

	session, err := upstreamHealthGetSession(baseURL, cfg)
	if err != nil {
		setUpstreamHealthError("登录上游面板失败: " + err.Error())
		return
	}

	window := cfg.ResolveWindow()
	previous := make(map[string]UpstreamHealthSnapshot, len(groups))
	for _, snapshot := range currentSnapshots() {
		previous[snapshot.Group] = snapshot
	}

	snapshots := make([]UpstreamHealthSnapshot, 0, len(groups))
	failures := make([]string, 0, len(groups))
	for _, binding := range groups {
		snapshot, fetchErr := upstreamHealthFetch(baseURL, session, binding, window)
		if fetchErr != nil {
			// 会话失效时重新登录后再试一次。重登成功则沿用新会话拉后续分组。
			newSession, loginErr := upstreamHealthLogin(baseURL, cfg.Username, cfg.Password)
			if loginErr != nil {
				failures = append(failures, fmt.Sprintf("%s: 重新登录失败 (%v)", binding.Upstream, loginErr))
				continue
			}
			session = newSession
			snapshot, fetchErr = upstreamHealthFetch(baseURL, session, binding, window)
			if fetchErr != nil {
				failures = append(failures, fmt.Sprintf("%s: %v", binding.Upstream, fetchErr))
				// 单个分组拉取失败不应让整页变空，沿用上一次的快照。
				if stale, ok := previous[binding.Upstream]; ok {
					snapshots = append(snapshots, stale)
				}
				continue
			}
		}
		snapshots = append(snapshots, snapshot)
	}

	if len(snapshots) == 0 {
		setUpstreamHealthError("获取模型健康度失败: " + strings.Join(failures, "; "))
		return
	}

	upstreamHealthMu.Lock()
	upstreamHealthSnapshots = snapshots
	upstreamHealthLastErr = strings.Join(failures, "; ")
	upstreamHealthSession = session
	upstreamHealthSessionExpire = time.Now().Add(30 * 24 * time.Hour)
	upstreamHealthMu.Unlock()

	models := 0
	for _, snapshot := range snapshots {
		models += len(snapshot.Models)
	}
	logger.LogInfo(nil, fmt.Sprintf("upstream model health synced: groups=%d models=%d window=%s", len(snapshots), models, window))
}

func currentSnapshots() []UpstreamHealthSnapshot {
	upstreamHealthMu.RLock()
	defer upstreamHealthMu.RUnlock()
	return upstreamHealthSnapshots
}

func setUpstreamHealthError(errMsg string) {
	upstreamHealthMu.Lock()
	upstreamHealthLastErr = errMsg
	upstreamHealthMu.Unlock()
	common.SysError("upstream model health sync: " + errMsg)
}

// upstreamHealthGetSession 返回可用的会话 cookie；无会话或已过期时重新登录。
func upstreamHealthGetSession(baseURL string, cfg *upstream_health_setting.UpstreamHealthSetting) (string, error) {
	upstreamHealthMu.RLock()
	session := upstreamHealthSession
	expire := upstreamHealthSessionExpire
	upstreamHealthMu.RUnlock()
	if session != "" && time.Now().Before(expire) {
		return session, nil
	}
	return upstreamHealthLogin(baseURL, cfg.Username, cfg.Password)
}

// upstreamHealthLogin 登录面板并提取 session cookie。
func upstreamHealthLogin(baseURL, username, password string) (string, error) {
	payload, err := common.Marshal(map[string]string{
		"username": username,
		"password": password,
	})
	if err != nil {
		return "", fmt.Errorf("marshal login payload: %w", err)
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/user/login", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")

	resp, err := upstreamHealthClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", err
	}
	if !gjson.GetBytes(body, "success").Bool() {
		return "", fmt.Errorf("登录被拒绝: %s", gjson.GetBytes(body, "message").String())
	}
	for _, cookie := range resp.Cookies() {
		if cookie.Name == "session" && cookie.Value != "" {
			expire := cookie.Expires
			if expire.IsZero() {
				expire = time.Now().Add(24 * time.Hour)
			}
			upstreamHealthMu.Lock()
			upstreamHealthSession = cookie.Value
			upstreamHealthSessionExpire = expire
			upstreamHealthMu.Unlock()
			return cookie.Value, nil
		}
	}
	return "", fmt.Errorf("登录响应未包含 session cookie")
}

// upstreamHealthFetch 拉取指定分组的模型健康度快照，含每个模型的时间槽序列。
func upstreamHealthFetch(baseURL, session string, binding upstream_health_setting.GroupBinding, window string) (UpstreamHealthSnapshot, error) {
	snapshot := UpstreamHealthSnapshot{Group: binding.Upstream, Alias: binding.Alias, Window: window}
	reqURL := fmt.Sprintf("%s/api/model_health/slot_status?group=%s&window=%s",
		baseURL, url.QueryEscape(binding.Upstream), url.QueryEscape(window))
	req, err := http.NewRequest(http.MethodGet, reqURL, nil)
	if err != nil {
		return snapshot, err
	}
	req.Header.Set("Cookie", "session="+session)
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")

	resp, err := upstreamHealthClient.Do(req)
	if err != nil {
		return snapshot, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return snapshot, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return snapshot, fmt.Errorf("会话失效 (HTTP 401)")
	}
	if !gjson.GetBytes(body, "success").Bool() {
		return snapshot, fmt.Errorf("面板返回错误: %s", gjson.GetBytes(body, "message").String())
	}
	for _, m := range gjson.GetBytes(body, "data.models").Array() {
		modelName := m.Get("model_name").String()
		displayName := m.Get("display_name").String()
		if displayName == "" {
			displayName = modelName
		}
		totalRequests := m.Get("total_requests").Int()
		successRate := m.Get("success_rate").Float()

		rawSlots := m.Get("slot_data").Array()
		slots := make([]HealthSlot, 0, len(rawSlots))
		for _, s := range rawSlots {
			slotRequests := s.Get("total_requests").Int()
			slotRate := s.Get("success_rate").Float()
			slots = append(slots, HealthSlot{
				Slot:          int(s.Get("slot").Int()),
				StartTime:     s.Get("start_time").Int(),
				EndTime:       s.Get("end_time").Int(),
				TotalRequests: slotRequests,
				SuccessCount:  s.Get("success_count").Int(),
				SuccessRate:   slotRate,
				Status:        healthStatusOf(slotRequests, slotRate),
			})
		}

		snapshot.Models = append(snapshot.Models, ModelHealth{
			Model:         modelName,
			DisplayName:   displayName,
			Status:        healthStatusOf(totalRequests, successRate),
			SuccessRate:   successRate,
			TotalRequests: totalRequests,
			SuccessCount:  m.Get("success_count").Int(),
			Slots:         slots,
		})
	}
	snapshot.SyncedAt = time.Now().Unix()
	return snapshot, nil
}

// healthStatusOf 按请求数与成功率判定健康状态，与页面图例口径一致。
func healthStatusOf(totalRequests int64, successRate float64) string {
	if totalRequests <= 0 {
		return HealthStatusEmpty
	}
	switch {
	case successRate >= healthyRateThreshold:
		return HealthStatusGreen
	case successRate >= degradedRateThreshold:
		return HealthStatusYellow
	default:
		return HealthStatusRed
	}
}
