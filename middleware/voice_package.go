package middleware

import (
	"net/http"
	"os"
	"strings"

	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
)

const (
	VoicePackageKeyIdKey     = "voice_package_key_id"
	VoicePackageTeamIdKey    = "voice_package_team_id"
	VoicePackageMemberIdKey  = "voice_package_member_id"
	VoicePackageUserIdKey    = "voice_package_user_id"
	VoicePackageTeamPlaceKey = "voice_package_team_place"
)

// VoicePackageWorkbench keeps package management and package speech off the
// relay hostname. Nginx may add the same restriction as defence in depth.
func VoicePackageWorkbench() gin.HandlerFunc {
	return func(c *gin.Context) {
		// The public Host is preserved by the reverse proxy. Forwarded headers
		// are client-controlled unless the proxy strips them, so they cannot
		// authorize a request that reached the relay hostname.
		host := strings.ToLower(strings.TrimSpace(c.Request.Host))
		allowed := strings.Split(os.Getenv("VOICE_PACKAGE_WORKBENCH_ORIGINS"), ",")
		if len(allowed) == 1 && strings.TrimSpace(allowed[0]) == "" {
			allowed = []string{"https://11labs.fans"}
		}
		for _, origin := range allowed {
			origin = strings.ToLower(strings.TrimSpace(strings.TrimSuffix(origin, "/")))
			if origin == "" {
				continue
			}
			if strings.Contains(origin, "://") {
				if strings.TrimPrefix(origin, "http://") == host || strings.TrimPrefix(origin, "https://") == host {
					c.Next()
					return
				}
				continue
			}
			if origin == host {
				c.Next()
				return
			}
		}
		c.AbortWithStatusJSON(http.StatusNotFound, gin.H{"error": gin.H{"message": "not found", "type": "invalid_request_error"}})
	}
}

// VoicePackageKeyAuth accepts only workbench package credentials. Ordinary
// relay tokens never enter this path and cannot select a channel or group.
func VoicePackageKeyAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		plaintext := strings.TrimSpace(c.GetHeader("Authorization"))
		if plaintext == "" {
			plaintext = strings.TrimSpace(c.GetHeader("x-api-key"))
		} else {
			if len(plaintext) < 7 || !strings.EqualFold(plaintext[:7], "Bearer ") {
				c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": gin.H{"message": "A voice package API key is required", "type": "invalid_request_error"}})
				return
			}
			plaintext = strings.TrimSpace(plaintext[7:])
		}
		if len(plaintext) != len(model.VoicePackageKeyPrefix)+48 {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": gin.H{"message": "A voice package API key is required", "type": "invalid_request_error"}})
			return
		}
		key, team, member, err := model.AuthenticateVoicePackageKey(plaintext)
		if err != nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": gin.H{"message": "Invalid or expired voice package API key", "type": "invalid_request_error"}})
			return
		}
		c.Set(VoicePackageKeyIdKey, key.Id)
		c.Set(VoicePackageTeamIdKey, team.Id)
		c.Set(VoicePackageMemberIdKey, member.Id)
		c.Set(VoicePackageUserIdKey, member.UserId)
		c.Set(VoicePackageTeamPlaceKey, team.PlacementName())
		c.Next()
	}
}
