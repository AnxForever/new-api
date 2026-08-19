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

// ModelHealth 单个模型在面板上的健康度快照。
type ModelHealth struct {
	Model         string  `json:"model"`
	Status        string  `json:"status"` // green / yellow / red
	SuccessRate   float64 `json:"success_rate"`
	TotalRequests int64   `json:"total_requests"`
	SuccessCount  int64   `json:"success_count"`
}

// UpstreamHealthSnapshot 一次同步得到的模型健康度快照。
type UpstreamHealthSnapshot struct {
	Group    string        `json:"group"`
	Window   string        `json:"window"`
	SyncedAt int64         `json:"synced_at"`
	Models   []ModelHealth `json:"models"`
}

var (
	upstreamHealthMu            sync.RWMutex
	upstreamHealthSnapshot      UpstreamHealthSnapshot
	upstreamHealthLastErr       string
	upstreamHealthSession       string
	upstreamHealthSessionExpire time.Time
	upstreamHealthClient        = &http.Client{Timeout: 20 * time.Second}
)

// GetUpstreamHealthSnapshot 返回最近一次同步的快照与错误信息。
func GetUpstreamHealthSnapshot() (UpstreamHealthSnapshot, string) {
	upstreamHealthMu.RLock()
	defer upstreamHealthMu.RUnlock()
	return upstreamHealthSnapshot, upstreamHealthLastErr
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

	session, err := upstreamHealthGetSession(baseURL, cfg)
	if err != nil {
		setUpstreamHealthError("登录上游面板失败: " + err.Error())
		return
	}

	snapshot, err := upstreamHealthFetch(baseURL, session, cfg.Group)
	if err != nil {
		// 会话失效时重新登录后再试一次
		session, loginErr := upstreamHealthLogin(baseURL, cfg.Username, cfg.Password)
		if loginErr != nil {
			setUpstreamHealthError("重新登录上游面板失败: " + loginErr.Error())
			return
		}
		snapshot, err = upstreamHealthFetch(baseURL, session, cfg.Group)
		if err != nil {
			setUpstreamHealthError("获取模型健康度失败: " + err.Error())
			return
		}
	}

	upstreamHealthMu.Lock()
	upstreamHealthSnapshot = snapshot
	upstreamHealthLastErr = ""
	upstreamHealthSession = session
	upstreamHealthSessionExpire = time.Now().Add(30 * 24 * time.Hour)
	upstreamHealthMu.Unlock()
	logger.LogInfo(nil, fmt.Sprintf("upstream model health synced: group=%s models=%d", snapshot.Group, len(snapshot.Models)))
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

// upstreamHealthFetch 拉取指定分组的模型健康度快照。
func upstreamHealthFetch(baseURL, session, group string) (UpstreamHealthSnapshot, error) {
	snapshot := UpstreamHealthSnapshot{Group: group, Window: "6h"}
	reqURL := fmt.Sprintf("%s/api/model_health/slot_status?group=%s&window=6h", baseURL, url.QueryEscape(group))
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
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return snapshot, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return snapshot, fmt.Errorf("会话失效 (HTTP 401)")
	}
	if !gjson.GetBytes(body, "success").Bool() {
		return snapshot, fmt.Errorf("面板返回错误: %s", gjson.GetBytes(body, "message").String())
	}
	now := time.Now().Unix()
	for _, m := range gjson.GetBytes(body, "data.models").Array() {
		snapshot.Models = append(snapshot.Models, ModelHealth{
			Model:         m.Get("model_name").String(),
			Status:        m.Get("current_status").String(),
			SuccessRate:   m.Get("success_rate").Float(),
			TotalRequests: m.Get("total_requests").Int(),
			SuccessCount:  m.Get("success_count").Int(),
		})
	}
	snapshot.SyncedAt = now
	return snapshot, nil
}
