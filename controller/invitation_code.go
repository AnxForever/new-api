package controller

import (
	"errors"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/model"
)

// GetInvitationCodes 邀请码列表（管理员）
func GetInvitationCodes(c *gin.Context) {
	pageInfo := common.GetPageQuery(c)

	var status *int
	if raw := strings.TrimSpace(c.Query("status")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil {
			common.ApiErrorI18n(c, i18n.MsgInvalidParams)
			return
		}
		status = &parsed
	}

	codes, total, err := model.GetInvitationCodes(
		pageInfo.GetStartIdx(), pageInfo.PageSize, status, c.Query("keyword"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	pageInfo.SetTotal(int(total))
	pageInfo.SetItems(codes)
	common.ApiSuccess(c, pageInfo)
}

// GenerateInvitationCodeRequest 批量生成邀请码的请求体。
type GenerateInvitationCodeRequest struct {
	Count  int    `json:"count"`  // 生成数量
	Quota  int64  `json:"quota"`  // 每个邀请码附带的赠送额度
	Remark string `json:"remark"` // 备注
}

// GenerateInvitationCodes 批量生成邀请码（管理员）
func GenerateInvitationCodes(c *gin.Context) {
	var req GenerateInvitationCodeRequest
	if err := common.DecodeJson(c.Request.Body, &req); err != nil {
		common.ApiErrorI18n(c, i18n.MsgInvalidParams)
		return
	}

	// 越界一律拒绝，不静默收敛：管理员填了 500 却只拿到 100 个码，
	// 比直接报错更难排查。
	if req.Count < 1 || req.Count > model.InvitationCodeMaxBatch {
		common.ApiErrorI18n(c, i18n.MsgInvitationCodeCountInvalid,
			map[string]any{"Max": model.InvitationCodeMaxBatch})
		return
	}

	// 赠送额度最终会写进 int32 的用户额度列。这里必须挡住越界值，
	// 否则转换时会翻成负数，等于给用户发了一笔负债。
	if req.Quota < 0 || req.Quota > int64(common.MaxQuota) {
		common.ApiErrorI18n(c, i18n.MsgInvitationCodeQuotaInvalid,
			map[string]any{"Max": common.MaxQuota})
		return
	}

	remark := strings.TrimSpace(req.Remark)
	if len(remark) > model.InvitationCodeMaxRemark {
		common.ApiErrorI18n(c, i18n.MsgInvitationCodeRemarkTooLong,
			map[string]any{"Max": model.InvitationCodeMaxRemark})
		return
	}

	codes, err := model.BatchCreateInvitationCodes(req.Count, req.Quota, remark, c.GetInt("id"))
	if err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, codes)
}

// UpdateInvitationCodeStatusRequest 启用/禁用邀请码的请求体。
type UpdateInvitationCodeStatusRequest struct {
	Status int `json:"status"` // 1 启用，-1 禁用
}

// UpdateInvitationCodeStatus 启用或禁用邀请码（管理员）。已核销的码不可改。
func UpdateInvitationCodeStatus(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiErrorI18n(c, i18n.MsgInvalidId)
		return
	}

	var req UpdateInvitationCodeStatusRequest
	if err := common.DecodeJson(c.Request.Body, &req); err != nil {
		common.ApiErrorI18n(c, i18n.MsgInvalidParams)
		return
	}

	if err := model.UpdateInvitationCodeStatus(id, req.Status); err != nil {
		if errors.Is(err, model.ErrInvitationCodeStatusNotAllowed) {
			common.ApiErrorI18n(c, i18n.MsgInvitationCodeStatusNotAllowed)
			return
		}
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, nil)
}

// DeleteInvitationCode 删除邀请码（管理员）
func DeleteInvitationCode(c *gin.Context) {
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil {
		common.ApiErrorI18n(c, i18n.MsgInvalidId)
		return
	}
	if err := model.DeleteInvitationCode(id); err != nil {
		common.ApiError(c, err)
		return
	}
	common.ApiSuccess(c, nil)
}
