package controller

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// 生图工作台的作品墙跑在 Cloudflare Worker 上（图片在 R2、元数据在 D1）。
// 这里只做管理员代理：读取/删除/隐藏都要求 AdminAuth，Worker 的密钥只留在服务端。
// 上报仍由工作台直连 Worker，不经过这里。

var galleryHTTPClient = &http.Client{Timeout: 15 * time.Second}

func galleryBaseURL() string {
	base := strings.TrimSpace(os.Getenv("GALLERY_API_BASE"))
	if base == "" {
		base = "https://gallery.anxforever.cn"
	}
	return strings.TrimRight(base, "/")
}

// 只接受 Worker 生成的 uuid，避免把路径拼进上游请求
func isGalleryWorkID(id string) bool {
	if len(id) != 36 {
		return false
	}
	for i, r := range id {
		switch i {
		case 8, 13, 18, 23:
			if r != '-' {
				return false
			}
		default:
			if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F')) {
				return false
			}
		}
	}
	return true
}

func proxyGallery(c *gin.Context, method string, path string, query url.Values, body []byte) {
	key := strings.TrimSpace(os.Getenv("GALLERY_ADMIN_KEY"))
	if key == "" {
		c.JSON(http.StatusServiceUnavailable, gin.H{"success": false, "message": "作品墙未配置 GALLERY_ADMIN_KEY"})
		return
	}

	target := galleryBaseURL() + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}

	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(c.Request.Context(), method, target, reader)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"success": false, "message": "请求作品墙失败"})
		return
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := galleryHTTPClient.Do(req)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"success": false, "message": "作品墙暂时不可用"})
		return
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"success": false, "message": "读取作品墙响应失败"})
		return
	}

	c.Data(resp.StatusCode, "application/json; charset=utf-8", data)
}

func GetGalleryWorks(c *gin.Context) {
	proxyGallery(c, http.MethodGet, "/api/works", c.Request.URL.Query(), nil)
}

func DeleteGalleryWork(c *gin.Context) {
	id := c.Param("id")
	if !isGalleryWorkID(id) {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "无效的作品 ID"})
		return
	}
	proxyGallery(c, http.MethodDelete, "/api/works/"+id, nil, nil)
}

func UpdateGalleryWork(c *gin.Context) {
	id := c.Param("id")
	if !isGalleryWorkID(id) {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "无效的作品 ID"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, 1<<20))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"success": false, "message": "读取请求失败"})
		return
	}
	proxyGallery(c, http.MethodPatch, "/api/works/"+id, nil, body)
}
