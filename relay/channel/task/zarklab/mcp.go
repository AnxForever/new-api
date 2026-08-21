package zarklab

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service"
)

// Zark Lab 只暴露一个 MCP 端点，所有能力都是它下面的 tool。
const mcpPath = "/v1/mcp"

var rpcSeq atomic.Int64

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

type toolCallParams struct {
	Name      string         `json:"name"`
	Arguments map[string]any `json:"arguments"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      int64           `json:"id"`
	Result  *rpcResult      `json:"result"`
	Error   *rpcError       `json:"error"`
	Raw     json.RawMessage `json:"-"`
}

type rpcResult struct {
	Content []rpcContent `json:"content"`
	IsError bool         `json:"isError"`
}

type rpcContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcError) Error() string {
	return fmt.Sprintf("mcp error %d: %s", e.Code, e.Message)
}

func mcpURL(baseURL string) string {
	return strings.TrimRight(baseURL, "/") + mcpPath
}

// buildToolCallBody 生成一次 tools/call 的 JSON-RPC 请求体。
func buildToolCallBody(tool string, args map[string]any) ([]byte, error) {
	if args == nil {
		args = map[string]any{}
	}
	return common.Marshal(rpcRequest{
		JSONRPC: "2.0",
		ID:      rpcSeq.Add(1),
		Method:  "tools/call",
		Params:  toolCallParams{Name: tool, Arguments: args},
	})
}

// decodeToolResult 把 MCP 的 content[].text 信封拆开，取出里面真正的 JSON 负载。
// Zark 把工具返回值以 text 形式塞在 content 里，所以要二次解析。
func decodeToolResult(body []byte, target any) error {
	var resp rpcResponse
	if err := common.Unmarshal(body, &resp); err != nil {
		return fmt.Errorf("decode mcp envelope failed: %w (body: %s)", err, truncate(body, 400))
	}
	if resp.Error != nil {
		return resp.Error
	}
	if resp.Result == nil {
		return fmt.Errorf("mcp response has no result (body: %s)", truncate(body, 400))
	}

	var sb strings.Builder
	for _, c := range resp.Result.Content {
		if c.Type == "text" {
			sb.WriteString(c.Text)
		}
	}
	payload := strings.TrimSpace(sb.String())
	if payload == "" {
		return fmt.Errorf("mcp result has no text content (body: %s)", truncate(body, 400))
	}
	if resp.Result.IsError {
		return fmt.Errorf("mcp tool reported error: %s", truncate([]byte(payload), 400))
	}
	if err := common.UnmarshalJsonStr(payload, target); err != nil {
		return fmt.Errorf("decode mcp tool payload failed: %w (payload: %s)", err, truncate([]byte(payload), 400))
	}
	return nil
}

// callTool 在轮询等无 gin 上下文的路径上直接发起一次 MCP 调用。
func callTool(baseURL, key, proxy, tool string, args map[string]any, target any) error {
	reqBody, err := buildToolCallBody(tool, args)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, mcpURL(baseURL), bytes.NewReader(reqBody))
	if err != nil {
		return err
	}
	setMCPHeaders(req.Header, key)

	client, err := service.GetHttpClientWithProxy(proxy)
	if err != nil {
		return fmt.Errorf("new proxy http client failed: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("mcp http %d: %s", resp.StatusCode, truncate(body, 400))
	}
	return decodeToolResult(body, target)
}

// setMCPHeaders 统一设置认证与协商头。
// Zark 用 X-API-Key 认证；换成 Authorization 会在边缘节点被 403 拦掉。
func setMCPHeaders(h http.Header, key string) {
	h.Set("Content-Type", "application/json")
	h.Set("Accept", "application/json, text/event-stream")
	h.Set("X-API-Key", key)
}

func truncate(b []byte, n int) string {
	if len(b) <= n {
		return string(b)
	}
	return string(b[:n]) + "..."
}
