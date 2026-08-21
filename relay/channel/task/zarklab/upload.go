package zarklab

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/QuantumNous/new-api/service"
)

// Zark 收图片有两条路：给公网 URL 让它自己拉，或者拿直传地址上传原始字节。
// 前者一次调用搞定，后者是 create_upload → PUT bytes → complete_upload 三步。
// 标准的 OpenAI /v1/images/edits 发的是 multipart 文件，所以两条都得支持。

type createUploadResult struct {
	Success bool `json:"success"`
	Uploads []struct {
		FileID    string            `json:"file_id"`
		UploadID  string            `json:"upload_id"`
		UploadURL string            `json:"upload_url"`
		Method    string            `json:"method"`
		Headers   map[string]string `json:"headers"`
	} `json:"uploads"`
}

type completeUploadResult struct {
	Success bool   `json:"success"`
	FileID  string `json:"file_id"`
	Status  string `json:"status"`
}

type importURLResult struct {
	Success bool `json:"success"`
	Files   []struct {
		FileID string `json:"file_id"`
	} `json:"files"`
}

// importImageURL 让 Zark 自己去拉取公网图片，返回可复用的 file id。
func importImageURL(baseURL, key, proxy, url string) (string, error) {
	var r importURLResult
	if err := callTool(baseURL, key, proxy, "import_file_from_url",
		map[string]any{"url": url}, &r); err != nil {
		return "", fmt.Errorf("import image url failed: %w", err)
	}
	if !r.Success || len(r.Files) == 0 {
		return "", fmt.Errorf("import image url returned no file id")
	}
	return r.Files[0].FileID, nil
}

// uploadImageBytes 走直传三步把原始字节送上去。
// filename 必须带扩展名——Zark 靠它推断 MIME 类型。
func uploadImageBytes(baseURL, key, proxy, filename, contentType string, data []byte) (string, error) {
	var created createUploadResult
	file := map[string]any{"filename": filename, "sizeBytes": len(data)}
	if contentType != "" {
		file["contentType"] = contentType
	}
	if err := callTool(baseURL, key, proxy, "create_upload",
		map[string]any{"files": []any{file}}, &created); err != nil {
		return "", fmt.Errorf("create upload failed: %w", err)
	}
	if !created.Success || len(created.Uploads) == 0 {
		return "", fmt.Errorf("create upload returned no slot")
	}
	slot := created.Uploads[0]

	method := slot.Method
	if method == "" {
		method = http.MethodPut
	}
	req, err := http.NewRequest(method, slot.UploadURL, bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	for k, v := range slot.Headers {
		req.Header.Set(k, v)
	}
	req.ContentLength = int64(len(data))

	client, err := service.GetHttpClientWithProxy(proxy)
	if err != nil {
		return "", fmt.Errorf("new proxy http client failed: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("upload bytes failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("upload bytes http %d: %s", resp.StatusCode, body)
	}

	// complete_upload 在 status=pending 时需要重试；processing 表示已受理，
	// 后续由 Zark 自行完成转码，此时 file id 已可用。
	for attempt := 0; attempt < 6; attempt++ {
		var done completeUploadResult
		if err := callTool(baseURL, key, proxy, "complete_upload",
			map[string]any{"uploadId": slot.UploadID}, &done); err != nil {
			return "", fmt.Errorf("complete upload failed: %w", err)
		}
		if done.Status != "pending" {
			if done.FileID != "" {
				return done.FileID, nil
			}
			return slot.FileID, nil
		}
		time.Sleep(time.Second)
	}
	return "", fmt.Errorf("upload stayed pending after retries")
}
