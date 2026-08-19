package controller

import (
	"errors"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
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
	Count        int      `json:"count"`         // 生成数量
	Quota        int64    `json:"quota"`         // 每个邀请码附带的赠送额度
	Remark       string   `json:"remark"`        // 备注
	UsableGroups []string `json:"usable_groups"` // 注册后授予新用户的可用分组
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

	// 只允许授予已配置倍率的分组：与用户编辑页、管理端下拉框的数据源一致，
	// 避免把无效分组写进邀请码，将来注册出无法使用的授权。
	validGroups := make([]string, 0, len(req.UsableGroups))
	seen := make(map[string]bool, len(req.UsableGroups))
	for _, g := range req.UsableGroups {
		g = strings.TrimSpace(g)
		if g == "" || seen[g] {
			continue
		}
		if !ratio_setting.ContainsGroupRatio(g) {
			common.ApiErrorI18n(c, i18n.MsgInvitationCodeGroupInvalid,
				map[string]any{"Group": g})
			return
		}
		seen[g] = true
		validGroups = append(validGroups, g)
	}

	codes, err := model.BatchCreateInvitationCodes(model.CreateInvitationCodesParams{
		Count:        req.Count,
		Quota:        req.Quota,
		Remark:       remark,
		UsableGroups: strings.Join(validGroups, ","),
		CreatedBy:    c.GetInt("id"),
	})
	if err != nil {
		common.ApiError(c, err)
		return
	}
	// 邀请码是带额度的准入凭证，生成即铸造价值，必须留有业务级审计。
	// 与 redemption.create 一致，不把码本身写进审计——那等于把凭证再抄一份。
	auditParams := map[string]interface{}{
		"count": req.Count,
		"quota": logger.LogQuota(int(req.Quota)),
	}
	if len(validGroups) > 0 {
		auditParams["usable_groups"] = strings.Join(validGroups, ",")
	}
	recordManageAudit(c, "invitation_code.create", auditParams)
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
	recordManageAudit(c, "invitation_code.status", map[string]interface{}{
		"id":     id,
		"status": req.Status,
	})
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
	recordManageAudit(c, "invitation_code.delete", map[string]interface{}{"id": id})
	common.ApiSuccess(c, nil)
}
