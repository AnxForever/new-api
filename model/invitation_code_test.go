package model

import (
	"math"
	"sync"
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/QuantumNous/new-api/common"
)

func useInvitationCodeDB(t *testing.T) *gorm.DB {
	t.Helper()
	previousDB := DB
	previousType := common.MainDatabaseType()

	// cache=shared 让并发用例里的多个连接看到同一个库，否则每条连接会各自
	// 拿到一个独立的 :memory: 实例，抢占测试就失去意义了。
	db, err := gorm.Open(sqlite.Open("file:invitation_test?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&InvitationCode{}))
	require.NoError(t, db.Where("1 = 1").Delete(&InvitationCode{}).Error)

	DB = db
	common.SetMainDatabaseType(common.DatabaseTypeSQLite)
	t.Cleanup(func() {
		DB = previousDB
		common.SetMainDatabaseType(previousType)
	})
	return db
}

func seedInvitationCode(t *testing.T, db *gorm.DB, code string, quota int64, status int) *InvitationCode {
	t.Helper()
	ic := &InvitationCode{Code: code, Quota: quota, Status: status, CreatedBy: 1}
	require.NoError(t, db.Create(ic).Error)
	return ic
}

func TestRedeemInvitationCodeMarksCodeUsedOnFirstRedemption(t *testing.T) {
	db := useInvitationCodeDB(t)
	seedInvitationCode(t, db, "ANX-AAAAAA", 500, InvitationCodeStatusActive)

	redeemed, err := RedeemInvitationCodeTx(db, "ANX-AAAAAA", 42)
	require.NoError(t, err)
	assert.Equal(t, InvitationCodeStatusUsed, redeemed.Status)
	assert.Equal(t, 42, redeemed.UsedBy)
	assert.NotZero(t, redeemed.UsedAt)
	assert.Equal(t, int64(500), redeemed.Quota)
}

// 一码一人是这个功能最核心的契约：核销过的码不能再换出第二个账号。
func TestRedeemInvitationCodeRejectsSecondRedemption(t *testing.T) {
	db := useInvitationCodeDB(t)
	seedInvitationCode(t, db, "ANX-BBBBBB", 500, InvitationCodeStatusActive)

	_, err := RedeemInvitationCodeTx(db, "ANX-BBBBBB", 1)
	require.NoError(t, err)

	_, err = RedeemInvitationCodeTx(db, "ANX-BBBBBB", 2)
	require.ErrorIs(t, err, ErrInvitationCodeInvalid)

	var stored InvitationCode
	require.NoError(t, db.Where("code = ?", "ANX-BBBBBB").First(&stored).Error)
	assert.Equal(t, 1, stored.UsedBy, "第二次核销不得覆盖首个使用者")
}

func TestRedeemInvitationCodeRejectsDisabledAndMissingCodes(t *testing.T) {
	db := useInvitationCodeDB(t)
	seedInvitationCode(t, db, "ANX-CCCCCC", 100, InvitationCodeStatusDisabled)
	seedInvitationCode(t, db, "ANX-DDDDDD", 100, InvitationCodeStatusUsed)

	for _, code := range []string{"ANX-CCCCCC", "ANX-DDDDDD", "ANX-NOTHER", ""} {
		_, err := RedeemInvitationCodeTx(db, code, 7)
		assert.ErrorIs(t, err, ErrInvitationCodeInvalid, "code=%q 应被拒绝", code)
	}
}

func TestRedeemInvitationCodeNormalizesCaseAndWhitespace(t *testing.T) {
	db := useInvitationCodeDB(t)
	seedInvitationCode(t, db, "ANX-EEEEEE", 100, InvitationCodeStatusActive)

	redeemed, err := RedeemInvitationCodeTx(db, "  anx-eeeeee  ", 9)
	require.NoError(t, err)
	assert.Equal(t, "ANX-EEEEEE", redeemed.Code)
}

// 并发下只允许一个请求核销成功——这正是修复前可以被用来重复领额度的洞。
func TestRedeemInvitationCodeAllowsExactlyOneWinnerUnderConcurrency(t *testing.T) {
	db := useInvitationCodeDB(t)
	seedInvitationCode(t, db, "ANX-FFFFFF", 800, InvitationCodeStatusActive)

	const contenders = 8
	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		winners  []int
		attempts = make([]error, contenders)
	)
	wg.Add(contenders)
	for i := 0; i < contenders; i++ {
		go func(userId int) {
			defer wg.Done()
			_, err := RedeemInvitationCodeTx(db, "ANX-FFFFFF", userId)
			attempts[userId] = err
			if err == nil {
				mu.Lock()
				winners = append(winners, userId)
				mu.Unlock()
			}
		}(i)
	}
	wg.Wait()

	require.Len(t, winners, 1, "同一个邀请码只能被核销一次，实际成功者: %v", winners)

	var stored InvitationCode
	require.NoError(t, db.Where("code = ?", "ANX-FFFFFF").First(&stored).Error)
	assert.Equal(t, InvitationCodeStatusUsed, stored.Status)
	assert.Equal(t, winners[0], stored.UsedBy)
}

// 额度列是 int32，越界值必须饱和而不是翻成负数——负额度等于给用户发钱。
func TestGrantQuotaSaturatesInsteadOfOverflowing(t *testing.T) {
	cases := []struct {
		name  string
		quota int64
		want  int
	}{
		{"零额度", 0, 0},
		{"负额度归零", -1, 0},
		{"正常额度", 500_000, 500_000},
		{"int32 上限", int64(common.MaxQuota), common.MaxQuota},
		{"超出 int32 被截断", int64(common.MaxQuota) + 1, common.MaxQuota},
		{"int64 极大值被截断", math.MaxInt64, common.MaxQuota},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ic := &InvitationCode{Code: "ANX-TESTQU", Quota: tc.quota}
			got := ic.GrantQuota()
			assert.Equal(t, tc.want, got)
			assert.GreaterOrEqual(t, got, 0, "赠送额度绝不能为负")
		})
	}
}

func TestBatchCreateInvitationCodesPersistsRequestedCount(t *testing.T) {
	db := useInvitationCodeDB(t)

	codes, err := BatchCreateInvitationCodes(CreateInvitationCodesParams{
		Count:        5,
		Quota:        1000,
		Remark:       "  批量测试  ",
		UsableGroups: "claude,glm",
		CreatedBy:    3,
	})
	require.NoError(t, err)
	require.Len(t, codes, 5)

	unique := make(map[string]bool, len(codes))
	for _, code := range codes {
		assert.False(t, unique[code], "批量生成不得出现重复码: %s", code)
		unique[code] = true
		assert.Regexp(t, `^ANX-[A-Z2-9]{6}$`, code)
	}

	var stored []InvitationCode
	require.NoError(t, db.Find(&stored).Error)
	require.Len(t, stored, 5)
	for _, ic := range stored {
		assert.Equal(t, InvitationCodeStatusActive, ic.Status)
		assert.Equal(t, int64(1000), ic.Quota)
		assert.Equal(t, 3, ic.CreatedBy)
		assert.Equal(t, "批量测试", ic.Remark, "备注应已去除首尾空白")
		assert.Equal(t, "claude,glm", ic.UsableGroups, "分组应随码持久化")
	}
}

func TestUpdateInvitationCodeStatusTogglesBetweenActiveAndDisabled(t *testing.T) {
	db := useInvitationCodeDB(t)
	code := seedInvitationCode(t, db, "ANX-TOGGLE", 100, InvitationCodeStatusActive)

	require.NoError(t, UpdateInvitationCodeStatus(code.Id, InvitationCodeStatusDisabled))
	var stored InvitationCode
	require.NoError(t, db.First(&stored, code.Id).Error)
	assert.Equal(t, InvitationCodeStatusDisabled, stored.Status)

	// 禁用后不可核销
	_, err := RedeemInvitationCodeTx(db, "ANX-TOGGLE", 5)
	require.ErrorIs(t, err, ErrInvitationCodeInvalid)

	require.NoError(t, UpdateInvitationCodeStatus(code.Id, InvitationCodeStatusActive))
	_, err = RedeemInvitationCodeTx(db, "ANX-TOGGLE", 5)
	require.NoError(t, err, "重新启用后应可正常核销")
}

// 已核销的码不能被改回可用，否则等于把已发放的额度重新变成一张可用票。
func TestUpdateInvitationCodeStatusRefusesToRevivePenUsedCode(t *testing.T) {
	db := useInvitationCodeDB(t)
	code := seedInvitationCode(t, db, "ANX-SPENT1", 100, InvitationCodeStatusUsed)

	err := UpdateInvitationCodeStatus(code.Id, InvitationCodeStatusActive)
	require.ErrorIs(t, err, ErrInvitationCodeStatusNotAllowed)

	var stored InvitationCode
	require.NoError(t, db.First(&stored, code.Id).Error)
	assert.Equal(t, InvitationCodeStatusUsed, stored.Status)
}

func TestUpdateInvitationCodeStatusRejectsUnknownTargetAndMissingId(t *testing.T) {
	db := useInvitationCodeDB(t)
	code := seedInvitationCode(t, db, "ANX-GUARD1", 100, InvitationCodeStatusActive)

	// 只允许 有效/禁用 两个目标状态，不能借这个接口把码直接标成已使用。
	for _, target := range []int{InvitationCodeStatusUsed, 7, -99} {
		assert.ErrorIs(t, UpdateInvitationCodeStatus(code.Id, target),
			ErrInvitationCodeStatusNotAllowed, "target=%d 应被拒绝", target)
	}
	assert.ErrorIs(t, UpdateInvitationCodeStatus(999999, InvitationCodeStatusDisabled),
		ErrInvitationCodeStatusNotAllowed)

	var stored InvitationCode
	require.NoError(t, db.First(&stored, code.Id).Error)
	assert.Equal(t, InvitationCodeStatusActive, stored.Status)
}

// useRegistrationDB 额外准备建号所需的表。用户不设邮箱，从而跳过邮箱唯一性
// 锁与校验分支，把测试焦点留在「邀请码核销 + 额度叠加 + 失败回滚」上。
func useRegistrationDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := useInvitationCodeDB(t)
	require.NoError(t, db.AutoMigrate(&User{}, &Log{}))
	// 必须 Unscoped：User 带软删除，普通 Delete 只写 deleted_at，残留行仍占用
	// username 唯一索引，重复运行同一用例时会撞唯一约束。
	require.NoError(t, db.Unscoped().Where("1 = 1").Delete(&User{}).Error)

	previousLogDB := LOG_DB
	previousQuota := common.QuotaForNewUser
	LOG_DB = db
	common.QuotaForNewUser = 1000
	t.Cleanup(func() {
		LOG_DB = previousLogDB
		common.QuotaForNewUser = previousQuota
	})
	return db
}

// 额度语义：邀请码是「额外奖励」，叠加在新用户默认额度之上，而不是替换它。
// 携带分组的邀请码：注册后新用户应拿到该码指定的可用分组，实现「不同码开不同组」。
func TestRegisterUserWithInvitationCodeGrantsUsableGroups(t *testing.T) {
	db := useRegistrationDB(t)
	ic := &InvitationCode{
		Code:         "ANX-GROUP1",
		Quota:        100,
		Status:       InvitationCodeStatusActive,
		UsableGroups: "claude,glm",
		CreatedBy:    1,
	}
	require.NoError(t, db.Create(ic).Error)

	user := &User{Username: "group-invitee", DisplayName: "group-invitee", Role: common.RoleCommonUser}
	_, err := RegisterUserWithInvitationCode(user, 0, "ANX-GROUP1")
	require.NoError(t, err)

	var stored User
	require.NoError(t, db.Where("username = ?", "group-invitee").First(&stored).Error)
	assert.Equal(t, "claude,glm", stored.UsableGroups, "邀请码的分组应授予新用户")
	assert.Equal(t, "claude,glm", GetUserGrantedGroups(stored.Id))
}

// 不带分组的邀请码不应给新用户留下任何授权。
func TestRegisterUserWithInvitationCodeWithoutGroupsGrantsNone(t *testing.T) {
	db := useRegistrationDB(t)
	seedInvitationCode(t, db, "ANX-NOGRP1", 100, InvitationCodeStatusActive)

	user := &User{Username: "plain-invitee", DisplayName: "plain-invitee", Role: common.RoleCommonUser}
	_, err := RegisterUserWithInvitationCode(user, 0, "ANX-NOGRP1")
	require.NoError(t, err)

	var stored User
	require.NoError(t, db.Where("username = ?", "plain-invitee").First(&stored).Error)
	assert.Empty(t, stored.UsableGroups)
}

func TestRegisterUserWithInvitationCodeAddsBonusOnTopOfDefaultQuota(t *testing.T) {
	db := useRegistrationDB(t)
	seedInvitationCode(t, db, "ANX-GRANT1", 250, InvitationCodeStatusActive)

	user := &User{Username: "invitee", DisplayName: "invitee", Role: common.RoleCommonUser}
	granted, err := RegisterUserWithInvitationCode(user, 0, "ANX-GRANT1")
	require.NoError(t, err)
	assert.Equal(t, 250, granted)

	var stored User
	require.NoError(t, db.Where("username = ?", "invitee").First(&stored).Error)
	assert.Equal(t, common.QuotaForNewUser+250, stored.Quota)

	var code InvitationCode
	require.NoError(t, db.Where("code = ?", "ANX-GRANT1").First(&code).Error)
	assert.Equal(t, InvitationCodeStatusUsed, code.Status)
	assert.Equal(t, stored.Id, code.UsedBy)
}

// 核销失败必须连同刚建的用户一起回滚，否则会留下「注册成功但没扣码」的账号。
func TestRegisterUserWithInvitationCodeRollsBackUserWhenCodeIsRejected(t *testing.T) {
	db := useRegistrationDB(t)
	seedInvitationCode(t, db, "ANX-TAKEN1", 250, InvitationCodeStatusUsed)

	user := &User{Username: "loser", DisplayName: "loser", Role: common.RoleCommonUser}
	_, err := RegisterUserWithInvitationCode(user, 0, "ANX-TAKEN1")
	require.ErrorIs(t, err, ErrInvitationCodeInvalid)

	var count int64
	require.NoError(t, db.Model(&User{}).Where("username = ?", "loser").Count(&count).Error)
	assert.Zero(t, count, "邀请码被拒后不得留下已创建的用户")
}

func TestRegisterUserWithInvitationCodeSkipsRedemptionWhenCodeIsEmpty(t *testing.T) {
	db := useRegistrationDB(t)

	user := &User{Username: "plain", DisplayName: "plain", Role: common.RoleCommonUser}
	granted, err := RegisterUserWithInvitationCode(user, 0, "")
	require.NoError(t, err)
	assert.Zero(t, granted)

	var stored User
	require.NoError(t, db.Where("username = ?", "plain").First(&stored).Error)
	assert.Equal(t, common.QuotaForNewUser, stored.Quota)
}

func TestGetInvitationCodesFiltersByStatusAndKeyword(t *testing.T) {
	db := useInvitationCodeDB(t)
	seedInvitationCode(t, db, "ANX-KEEP01", 100, InvitationCodeStatusActive)
	seedInvitationCode(t, db, "ANX-KEEP02", 100, InvitationCodeStatusUsed)
	promo := seedInvitationCode(t, db, "ANX-PROMO1", 100, InvitationCodeStatusActive)
	promo.Remark = "春季活动"
	require.NoError(t, db.Save(promo).Error)

	active := InvitationCodeStatusActive
	codes, total, err := GetInvitationCodes(0, 10, &active, "")
	require.NoError(t, err)
	assert.EqualValues(t, 2, total)
	assert.Len(t, codes, 2)

	codes, total, err = GetInvitationCodes(0, 10, nil, "keep01")
	require.NoError(t, err)
	assert.EqualValues(t, 1, total)
	require.Len(t, codes, 1)
	assert.Equal(t, "ANX-KEEP01", codes[0].Code)

	codes, total, err = GetInvitationCodes(0, 10, nil, "春季")
	require.NoError(t, err)
	assert.EqualValues(t, 1, total)
	require.Len(t, codes, 1)
	assert.Equal(t, "ANX-PROMO1", codes[0].Code)
}
