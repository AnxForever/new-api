package middleware

import (
	"net/http"
	"sort"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/jsplugin"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

const VibiSubmissionOnceContextKey = "vibi_task_submit_single_attempt"

// Vibi does not document idempotent paid submission. A transport failure may
// occur after acceptance, so automatic channel retries must not submit again.
func VibiSubmissionSingleAttempt() gin.HandlerFunc {
	return func(c *gin.Context) {
		if value, ok := c.Get(jsplugin.ContextKeyPinnedPlugin); ok && c.Request.Method == http.MethodPost {
			if pinned, valid := value.(jsplugin.PinnedPlugin); valid && pinned.Plugin != nil && pinned.Plugin.Meta.Key == "vibi" {
				c.Set(VibiSubmissionOnceContextKey, true)
			}
		}
		c.Next()
	}
}

// VibiPlaygroundSession translates the already-verified dashboard session
// into a server-only Request.Context assertion for the inner task-plugin
// Gin engine. Browser-supplied headers, query values and cookies are never
// accepted as a substitute for this context value.
func VibiPlaygroundSession(next gin.HandlerFunc) gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.GetBool("use_access_token") {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
				"success": false,
				"message": "a dashboard login session is required",
			})
			return
		}
		identity, ok := GetSessionAuthIdentity(c)
		if !ok || identity.UserID <= 0 {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
				"success": false,
				"message": "a dashboard login session is required",
			})
			return
		}
		if !rewriteVibiPlaygroundPath(c.Request) {
			c.AbortWithStatusJSON(http.StatusNotFound, gin.H{
				"success": false,
				"message": "voice task route not found",
			})
			return
		}
		ensureVoiceTaskGroup(c)
		c.Request = c.Request.WithContext(WithVibiPlaygroundSession(c.Request.Context(), identity))
		next(c)
	}
}

// ensureVoiceTaskGroup is a no-op placeholder: the group must be chosen inside
// the plugin engine, see resolveVoiceTaskGroup.
func ensureVoiceTaskGroup(*gin.Context) {}

// resolveVoiceTaskGroup returns the group a browser-session voice task should
// route through. Sites split groups by purpose, so the session's chat group
// often has no voice channel and the task plugin would answer 503 no eligible
// channel. Returns "" when the user's own group already serves the model.
func resolveVoiceTaskGroup(c *gin.Context, userGroup string) string {
	request := &struct {
		Model string `json:"model"`
	}{}
	if err := common.UnmarshalBodyReusable(c, request); err != nil || request.Model == "" {
		return ""
	}
	filter := []dto.ChannelFilter{
		{Kind: dto.FilterTaskPluginIdentity, TaskPluginKey: "vibi"},
		{Kind: dto.FilterRequestPath, RequestPath: c.Request.URL.Path},
	}
	if value, exists := c.Get(jsplugin.ContextKeyPinnedPlugin); exists {
		if pinned, valid := value.(jsplugin.PinnedPlugin); valid && pinned.Plugin != nil && pinned.Plugin.Meta.Key == "vibi" {
			for _, channelType := range pinned.Plugin.Meta.ChannelTypes {
				filter[0].TaskPluginChannelTypes = append(filter[0].TaskPluginChannelTypes, channelType)
			}
		}
	}
	if channel, err := model.GetChannel(userGroup, request.Model, 0, filter); err == nil && channel != nil && channel.Status == common.ChannelStatusEnabled {
		return ""
	}
	usable := service.GetUserUsableGroups(userGroup)
	candidates := make([]string, 0, len(usable))
	for name := range usable {
		if name != userGroup {
			candidates = append(candidates, name)
		}
	}
	sort.Strings(candidates)
	for _, name := range candidates {
		channel, channelErr := model.GetChannel(name, request.Model, 0, filter)
		if channelErr != nil || channel == nil || channel.Status != common.ChannelStatusEnabled {
			continue
		}
		return name
	}
	return ""
}

func rewriteVibiPlaygroundPath(request *http.Request) bool {
	const alias = "/pg/vibi"
	if request == nil || request.URL == nil {
		return false
	}
	path := request.URL.Path
	if path != alias && !strings.HasPrefix(path, alias+"/") {
		return false
	}
	for _, part := range strings.Split(path, "/") {
		if part == "." || part == ".." {
			return false
		}
	}
	path = "/vibi" + strings.TrimPrefix(path, alias)
	request.URL.Path = path
	request.URL.RawPath = ""
	request.RequestURI = request.URL.RequestURI()
	return true
}
