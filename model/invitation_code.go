package model

import (
	crand "crypto/rand"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
)

// InvitationCode 邀请码（二创：邀请码注册）
//
// 一码一人：核销成功后 Status 置为 InvitationCodeStatusUsed，不可再次使用。
type InvitationCode struct {
	Id        int    `json:"id" gorm:"primaryKey"`
	Code  string `json:"code" gorm:"type:varchar(32);uniqueIndex"` // 邀请码
	Quota int64  `json:"quota" gorm:"type:bigint;default:0"`       // 注册赠送额度（叠加在新用户默认额度之上）
	// Status 刻意不加 `default:1`：GORM 在 Create 时把零值字段视为「未设置」并回退到
	// 列默认值，那样 Status = InvitationCodeStatusUsed（0）会被静默写成 1，等于把已
	// 核销的码复活。默认值由创建方显式指定（见 BatchCreateInvitationCodes）。
	Status int `json:"status" gorm:"type:int"` // 1 有效 0 已使用 -1 禁用
	// UsableGroups 是该邀请码注册后授予新用户的可用分组，逗号分隔。核销时写入
	// User.UsableGroups，从而实现「不同的码开通不同的分组」。为空表示不额外授权。
	UsableGroups string `json:"usable_groups" gorm:"type:varchar(512)"`
	CreatedBy    int    `json:"created_by" gorm:"type:int"`        // 创建者（管理员）
	UsedBy       int    `json:"used_by" gorm:"type:int;default:0"` // 使用者
	Remark    string `json:"remark" gorm:"type:varchar(255)"`          // 备注
	CreatedAt int64  `json:"created_at" gorm:"autoCreateTime"`
	UsedAt    int64  `json:"used_at" gorm:"type:bigint;default:0"`
}

func (InvitationCode) TableName() string {
	return "invitation_codes"
}

const (
	InvitationCodeStatusUsed     = 0
	InvitationCodeStatusActive   = 1
	InvitationCodeStatusDisabled = -1
)

const (
	invitationCodePrefix    = "ANX-"
	invitationCodeBodyLen   = 6
	invitationCodeMaxRetry  = 10
	InvitationCodeMaxRemark = 255
	// InvitationCodeMaxBatch 单次批量生成上限。
	InvitationCodeMaxBatch = 100
)

// InvitationCodeCharset 去掉了 0/O/1/I 等易混淆字符，便于人工抄写。
// 长度 32 且整除 256，所以下面按字节取模不会引入 modulo bias。
const InvitationCodeCharset = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

var (
	// ErrInvitationCodeInvalid 覆盖「不存在 / 已被使用 / 已禁用 / 并发抢占失败」四种情况。
	// 对外统一成一个错误，避免暴露某个码是否存在。
	ErrInvitationCodeInvalid = errors.New("invitation code is invalid or already used")
	ErrInvitationCodeGenFail = errors.New("failed to generate a unique invitation code")
	// ErrInvitationCodeStatusNotAllowed 表示目标状态非法，或该码已被使用因而不可再改。
	ErrInvitationCodeStatusNotAllowed = errors.New("invitation code status cannot be changed")
)

// NormalizeInvitationCode 统一大小写与空白，用户抄写时不必在意大小写。
func NormalizeInvitationCode(code string) string {
	return strings.ToUpper(strings.TrimSpace(code))
}

// GrantQuota 返回可安全写入用户额度列的赠送额度。
//
// 额度列是 int32，而本表用 bigint 存储，所以这里做饱和收敛：负数归零、
// 超出上限截断到 MaxQuota，绝不产生负额度。创建接口已经拒绝越界输入，
// 这里是纵深防御，防止历史数据或直接改库绕过校验。
func (ic *InvitationCode) GrantQuota() int {
	if ic == nil || ic.Quota <= 0 {
		return 0
	}
	if ic.Quota > int64(common.MaxQuota) {
		common.SysError(fmt.Sprintf(
			"invitation code %s carries quota %d exceeding int32 range, clamped to %d",
			ic.Code, ic.Quota, common.MaxQuota))
		return common.MaxQuota
	}
	return int(ic.Quota)
}

// randomInvitationCodeBody 使用 crypto/rand 生成码体。
// 邀请码是带额度的准入凭证，必须不可预测，不能用 math/rand。
func randomInvitationCodeBody() (string, error) {
	buf := make([]byte, invitationCodeBodyLen)
	if _, err := crand.Read(buf); err != nil {
		return "", err
	}
	out := make([]byte, invitationCodeBodyLen)
	for i, v := range buf {
		out[i] = InvitationCodeCharset[int(v)%len(InvitationCodeCharset)]
	}
	return string(out), nil
}

// generateUniqueInvitationCode 生成一个库内与本批次内都不重复的邀请码。
func generateUniqueInvitationCode(tx *gorm.DB, pending map[string]bool) (string, error) {
	for i := 0; i < invitationCodeMaxRetry; i++ {
		body, err := randomInvitationCodeBody()
		if err != nil {
			return "", err
		}
		code := invitationCodePrefix + body
		if pending[code] {
			continue
		}
		var count int64
		if err := tx.Model(&InvitationCode{}).Where("code = ?", code).Count(&count).Error; err != nil {
			return "", err
		}
		if count == 0 {
			return code, nil
		}
	}
	return "", ErrInvitationCodeGenFail
}

// BatchCreateInvitationCodes 在单个事务内批量生成邀请码，返回生成的码。
//
// 事务保证「要么全部生成，要么一个都不留」，避免中途失败时管理员看到报错、
// 库里却已经躺着半批码。唯一索引兜底并发撞码。
// CreateInvitationCodesParams 批量生成邀请码的参数。
type CreateInvitationCodesParams struct {
	Count        int
	Quota        int64
	Remark       string
	UsableGroups string // 逗号分隔，注册后授予新用户的可用分组
	CreatedBy    int
}

func BatchCreateInvitationCodes(params CreateInvitationCodesParams) ([]string, error) {
	codes := make([]string, 0, params.Count)
	records := make([]*InvitationCode, 0, params.Count)
	pending := make(map[string]bool, params.Count)
	remark := strings.TrimSpace(params.Remark)
	usableGroups := strings.TrimSpace(params.UsableGroups)

	err := DB.Transaction(func(tx *gorm.DB) error {
		for i := 0; i < params.Count; i++ {
			code, err := generateUniqueInvitationCode(tx, pending)
			if err != nil {
				return err
			}
			pending[code] = true
			codes = append(codes, code)
			records = append(records, &InvitationCode{
				Code:         code,
				Quota:        params.Quota,
				Status:       InvitationCodeStatusActive,
				UsableGroups: usableGroups,
				CreatedBy:    params.CreatedBy,
				Remark:       remark,
			})
		}
		return tx.Create(&records).Error
	})
	if err != nil {
		return nil, err
	}
	return codes, nil
}

func GetInvitationCodeByCode(code string) (*InvitationCode, error) {
	var ic InvitationCode
	if err := DB.Where("code = ?", NormalizeInvitationCode(code)).First(&ic).Error; err != nil {
		return nil, err
	}
	return &ic, nil
}

// RedeemInvitationCodeTx 在给定事务内原子核销邀请码。
//
// 用带条件的 UPDATE 而不是「先查再写」：status = 1 是更新条件的一部分，
// 所以并发下只有第一个请求的 RowsAffected 会是 1，其余全部拿到 0。这在
// SQLite / MySQL / PostgreSQL 上都是单语句原子操作，不依赖 SELECT ... FOR UPDATE
// （SQLite 没有该语法）。
//
// 必须传 map 而非 struct：Status 的目标值是零值，struct 形式会被 GORM 忽略。
func RedeemInvitationCodeTx(tx *gorm.DB, code string, userId int) (*InvitationCode, error) {
	normalized := NormalizeInvitationCode(code)
	if normalized == "" {
		return nil, ErrInvitationCodeInvalid
	}

	result := tx.Model(&InvitationCode{}).
		Where("code = ? AND status = ?", normalized, InvitationCodeStatusActive).
		Updates(map[string]any{
			"status":  InvitationCodeStatusUsed,
			"used_by": userId,
			"used_at": time.Now().Unix(),
		})
	if result.Error != nil {
		return nil, result.Error
	}
	if result.RowsAffected == 0 {
		return nil, ErrInvitationCodeInvalid
	}

	var ic InvitationCode
	if err := tx.Where("code = ?", normalized).First(&ic).Error; err != nil {
		return nil, err
	}
	return &ic, nil
}

// GetInvitationCodes 分页查询邀请码，status 为 nil 表示不限状态。
func GetInvitationCodes(startIdx, num int, status *int, keyword string) ([]*InvitationCode, int64, error) {
	query := DB.Model(&InvitationCode{})
	if status != nil {
		query = query.Where("status = ?", *status)
	}
	if keyword = strings.TrimSpace(keyword); keyword != "" {
		query = query.Where("code LIKE ? OR remark LIKE ?",
			"%"+NormalizeInvitationCode(keyword)+"%", "%"+keyword+"%")
	}

	var total int64
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}

	var codes []*InvitationCode
	err := query.Order("id desc").Limit(num).Offset(startIdx).Find(&codes).Error
	return codes, total, err
}

// RegisterUserWithInvitationCode 在单个事务内完成「建号 → 核销邀请码 → 叠加额度」，
// 返回邀请码实际赠送的额度。
//
// 三步必须同事务：核销用的是带 status 条件的 UPDATE，并发下只有一个请求能拿到
// RowsAffected=1，其余会拿到 ErrInvitationCodeInvalid 并把整个事务回滚——包括刚建的
// 用户。这样同一个邀请码永远只能换出一个账号，也不会留下「注册成功但码没核销」的
// 中间态。
//
// code 为空表示未启用邀请码注册，此时退化为普通建号。
func RegisterUserWithInvitationCode(user *User, inviterId int, code string) (int, error) {
	var granted int
	var grantedGroups string

	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := user.InsertWithTx(tx, inviterId); err != nil {
			return err
		}
		if strings.TrimSpace(code) == "" {
			return nil
		}

		ic, err := RedeemInvitationCodeTx(tx, code, user.Id)
		if err != nil {
			return err
		}

		// 邀请码携带的可用分组授予新用户。InsertWithTx 不会设置该字段，这里直接写入。
		if groups := strings.TrimSpace(ic.UsableGroups); groups != "" {
			grantedGroups = groups
			if err := tx.Model(&User{}).Where("id = ?", user.Id).
				Update("usable_groups", groups).Error; err != nil {
				return err
			}
		}

		// InsertWithTx 内部会把额度重置为 QuotaForNewUser，所以叠加只能放在建号之后。
		// 用 SQL 表达式自增而不是读改写，避免覆盖同事务里的其他额度变更。
		granted = ic.GrantQuota()
		if granted == 0 {
			return nil
		}
		return tx.Model(&User{}).Where("id = ?", user.Id).
			Update("quota", gorm.Expr("quota + ?", granted)).Error
	})
	if err != nil {
		return 0, err
	}

	user.finishInsert(inviterId)

	if grantedGroups != "" {
		user.UsableGroups = grantedGroups
	}
	if granted > 0 {
		user.Quota += granted
		RecordLog(user.Id, LogTypeSystem, fmt.Sprintf("使用邀请码 %s 注册赠送 %s",
			NormalizeInvitationCode(code), logger.LogQuota(granted)))
	}
	return granted, nil
}

// UpdateInvitationCodeStatus 在「有效」和「禁用」之间切换邀请码状态。
//
// 已核销的码不允许改回有效：那等于把一个已经发出去额度的码重新变成可用，
// 所以这里用 status <> Used 作为更新条件，让数据库来兜住这条规则，而不是
// 先查后判——后者在并发核销时会漏。
func UpdateInvitationCodeStatus(id int, status int) error {
	if status != InvitationCodeStatusActive && status != InvitationCodeStatusDisabled {
		return ErrInvitationCodeStatusNotAllowed
	}

	result := DB.Model(&InvitationCode{}).
		Where("id = ? AND status <> ?", id, InvitationCodeStatusUsed).
		Update("status", status)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		// 要么 id 不存在，要么这个码已经被使用过。
		return ErrInvitationCodeStatusNotAllowed
	}
	return nil
}

func DeleteInvitationCode(id int) error {
	result := DB.Delete(&InvitationCode{}, id)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}
