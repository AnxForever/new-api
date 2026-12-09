package controller

import (
	"errors"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type voiceEntitlementView struct {
	Enabled        bool   `json:"enabled"`
	QuotaLimit     int    `json:"quota_limit"`
	QuotaRemaining int    `json:"quota_remaining"`
	QuotaUsed      int    `json:"quota_used"`
	CloneSlotLimit int    `json:"clone_slot_limit"`
	CloneSlotsUsed int64  `json:"clone_slots_used"`
	ExpiresAt      int64  `json:"expires_at"`
	TokenId        int    `json:"token_id"`
	TokenKey       string `json:"token_key,omitempty"`
}

func buildVoiceEntitlementView(entitlement *model.UserVoiceEntitlement, tokenKey string) (*voiceEntitlementView, error) {
	if entitlement == nil {
		return nil, nil
	}
	view := &voiceEntitlementView{
		Enabled:        entitlement.Enabled,
		QuotaLimit:     entitlement.QuotaLimit,
		CloneSlotLimit: entitlement.CloneSlotLimit,
		ExpiresAt:      entitlement.ExpiresAt,
		TokenId:        entitlement.TokenId,
		TokenKey:       tokenKey,
	}
	if token, err := model.GetTokenById(entitlement.TokenId); err == nil && token != nil {
		view.QuotaRemaining = token.RemainQuota
		view.QuotaUsed = token.UsedQuota
	}
	used, err := model.CountOfficialClonesForGroup(entitlement.UserId, model.ElevenLabsCloneGroup)
	if err != nil {
		return nil, err
	}
	view.CloneSlotsUsed = used
	return view, nil
}

// GetUserVoiceEntitlement returns the admin-managed 11labs grant for one user.
func GetUserVoiceEntitlement(c *gin.Context) {
	userId, err := strconv.Atoi(c.Param("id"))
	if err != nil || userId <= 0 {
		common.ApiErrorMsg(c, "Invalid user")
		return
	}
	entitlement, err := model.GetVoiceEntitlementByUser(userId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	view, err := buildVoiceEntitlementView(entitlement, "")
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, view)
}

// UpsertUserVoiceEntitlement grants or updates the private 11labs route. The
// linked token keeps the ordinary quota pre-consume/settlement path; the
// entitlement only gates who may use that token and how many clones they keep.
func UpsertUserVoiceEntitlement(c *gin.Context) {
	userId, err := strconv.Atoi(c.Param("id"))
	if err != nil || userId <= 0 {
		common.ApiErrorMsg(c, "Invalid user")
		return
	}
	var request struct {
		QuotaLimit     int   `json:"quota_limit"`
		CloneSlotLimit int   `json:"clone_slot_limit"`
		ExpiresAt      int64 `json:"expires_at"`
	}
	if err := common.DecodeJson(c.Request.Body, &request); err != nil {
		common.ApiErrorMsg(c, "Invalid request")
		return
	}
	if request.QuotaLimit <= 0 || request.QuotaLimit > maxTokenQuota() {
		common.ApiErrorMsg(c, "Quota is outside the allowed range")
		return
	}
	if request.CloneSlotLimit < 1 || request.CloneSlotLimit > 30 {
		common.ApiErrorMsg(c, "Clone slots must be between 1 and 30")
		return
	}
	if request.ExpiresAt > 0 && request.ExpiresAt <= time.Now().Unix() {
		common.ApiErrorMsg(c, "Expiry must be in the future")
		return
	}

	createdKey := ""
	err = model.DB.Transaction(func(tx *gorm.DB) error {
		var user model.User
		if err := tx.First(&user, userId).Error; err != nil {
			return err
		}
		var entitlement model.UserVoiceEntitlement
		err := tx.Where("user_id = ?", userId).First(&entitlement).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		isNew := errors.Is(err, gorm.ErrRecordNotFound)
		var token model.Token
		if !isNew {
			if err := tx.First(&token, entitlement.TokenId).Error; err != nil {
				return err
			}
		}
		if isNew || token.Id == 0 {
			key, err := common.GenerateKey()
			if err != nil {
				return err
			}
			expired := int64(-1)
			if request.ExpiresAt > 0 {
				expired = request.ExpiresAt
			}
			token = model.Token{
				UserId:              userId,
				Key:                 key,
				Status:              common.TokenStatusEnabled,
				Name:                "11labs-" + strconv.Itoa(userId),
				CreatedTime:         common.GetTimestamp(),
				AccessedTime:        common.GetTimestamp(),
				ExpiredTime:         expired,
				RemainQuota:         request.QuotaLimit,
				UnlimitedQuota:      false,
				ModelLimitsEnabled:  false,
				Group:               model.ElevenLabsCloneGroup,
				AllowUserQuotaQuery: true,
			}
			if err := tx.Create(&token).Error; err != nil {
				return err
			}
			createdKey = key
		} else {
			token.Status = common.TokenStatusEnabled
			token.ExpiredTime = -1
			if request.ExpiresAt > 0 {
				token.ExpiredTime = request.ExpiresAt
			}
			token.RemainQuota = max(0, request.QuotaLimit-token.UsedQuota)
			token.UnlimitedQuota = false
			if err := tx.Model(&token).Select("status", "expired_time", "remain_quota", "unlimited_quota").Updates(&token).Error; err != nil {
				return err
			}
		}
		entitlement.UserId = userId
		entitlement.TokenId = token.Id
		entitlement.QuotaLimit = request.QuotaLimit
		entitlement.CloneSlotLimit = request.CloneSlotLimit
		entitlement.ExpiresAt = request.ExpiresAt
		entitlement.Enabled = true
		if isNew {
			return tx.Create(&entitlement).Error
		}
		return tx.Model(&model.UserVoiceEntitlement{}).
			Where("id = ?", entitlement.Id).
			Updates(map[string]any{
				"token_id":         entitlement.TokenId,
				"quota_limit":      entitlement.QuotaLimit,
				"clone_slot_limit": entitlement.CloneSlotLimit,
				"expires_at":       entitlement.ExpiresAt,
				"enabled":          true,
			}).Error
	})
	if err != nil {
		common.ApiError(c, err)
		return
	}
	_ = model.InvalidateUserTokensCache(userId)
	entitlement, err := model.GetVoiceEntitlementByUser(userId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	view, err := buildVoiceEntitlementView(entitlement, createdKey)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, view)
}

// DeleteUserVoiceEntitlement revokes the private route immediately.
func DeleteUserVoiceEntitlement(c *gin.Context) {
	userId, err := strconv.Atoi(c.Param("id"))
	if err != nil || userId <= 0 {
		common.ApiErrorMsg(c, "Invalid user")
		return
	}
	entitlement, err := model.GetVoiceEntitlementByUser(userId)
	if err != nil {
		common.ApiError(c, err)
		return
	}
	if entitlement == nil {
		common.ApiSuccess(c, nil)
		return
	}
	err = model.DB.Transaction(func(tx *gorm.DB) error {
		var token model.Token
		if err := tx.First(&token, entitlement.TokenId).Error; err != nil {
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
		} else {
			token.Status = common.TokenStatusDisabled
			if err := tx.Model(&token).Select("status").Updates(&token).Error; err != nil {
				return err
			}
		}
		return tx.Where("id = ?", entitlement.Id).Delete(&model.UserVoiceEntitlement{}).Error
	})
	if err != nil {
		common.ApiError(c, err)
		return
	}
	_ = model.InvalidateUserTokensCache(userId)
	common.ApiSuccess(c, nil)
}
