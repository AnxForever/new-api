package model

import (
	"errors"
	"fmt"
	"strconv"
	"sync"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func useRegistrationRewardDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := useRegistrationDB(t)
	oldNew, oldInvitee, oldInviter := common.QuotaForNewUser, common.QuotaForInvitee, common.QuotaForInviter
	payment := operation_setting.GetPaymentSetting()
	oldPayment := *payment
	common.QuotaForNewUser = 0
	common.QuotaForInvitee = 10000
	common.QuotaForInviter = 50000
	payment.ComplianceConfirmed = true
	payment.ComplianceTermsVersion = operation_setting.CurrentComplianceTermsVersion
	t.Cleanup(func() {
		common.QuotaForNewUser, common.QuotaForInvitee, common.QuotaForInviter = oldNew, oldInvitee, oldInviter
		*payment = oldPayment
	})
	return db
}

func seedRewardInviter(t *testing.T, db *gorm.DB) *User {
	t.Helper()
	inviter := &User{Username: "reward-inviter", AffCode: "reward-code", Quota: 700}
	require.NoError(t, db.Create(inviter).Error)
	return inviter
}

func readRewardUser(t *testing.T, db *gorm.DB, id int) User {
	t.Helper()
	var user User
	require.NoError(t, db.First(&user, id).Error)
	return user
}

func TestRegistrationRewardsCommitOnceAcrossCreationPaths(t *testing.T) {
	for _, path := range []string{"password", "invitation", "oauth"} {
		t.Run(path, func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			inviter := seedRewardInviter(t, db)
			user := &User{Username: "reward-invitee", Role: common.RoleCommonUser}
			wantQuota := common.QuotaForInvitee
			switch path {
			case "password":
				require.NoError(t, user.Insert(inviter.Id))
			case "invitation":
				seedInvitationCode(t, db, "ANX-REWARD", 2500, InvitationCodeStatusActive)
				granted, err := RegisterUserWithInvitationCode(user, inviter.Id, "ANX-REWARD")
				require.NoError(t, err)
				assert.Equal(t, 2500, granted)
				wantQuota += granted
			case "oauth":
				require.NoError(t, db.Transaction(func(tx *gorm.DB) error {
					return user.InsertWithTx(tx, inviter.Id)
				}))
			}

			stored := readRewardUser(t, db, user.Id)
			assert.Equal(t, wantQuota, stored.Quota)
			assert.Equal(t, wantQuota, user.Quota)
			assert.Equal(t, inviter.Id, stored.InviterId)
			owner := readRewardUser(t, db, inviter.Id)
			assert.Equal(t, 700, owner.Quota, "referrals must use the existing affiliate wallet")
			assert.Equal(t, 50000, owner.AffQuota)
			assert.Equal(t, 50000, owner.AffHistoryQuota)
			assert.Equal(t, 1, owner.AffCount)

			// Retried post-commit hooks must never issue another credit, even if
			// the administrator changes reward amounts before the retry.
			common.QuotaForInvitee = 20000
			common.QuotaForInviter = 100000
			for range 2 {
				user.FinishInsert(inviter.Id)
				user.FinalizeOAuthUserCreation(inviter.Id)
			}
			assert.Equal(t, wantQuota, readRewardUser(t, db, user.Id).Quota)
			owner = readRewardUser(t, db, inviter.Id)
			assert.Equal(t, 700, owner.Quota)
			assert.Equal(t, 50000, owner.AffQuota)
			assert.Equal(t, 50000, owner.AffHistoryQuota)
			assert.Equal(t, 1, owner.AffCount)
		})
	}
}

func TestRegistrationRewardsRollBackWithRejectedInvitation(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	seedInvitationCode(t, db, "ANX-REJECT", 2500, InvitationCodeStatusUsed)
	user := &User{Username: "rejected-invitee"}

	_, err := RegisterUserWithInvitationCode(user, inviter.Id, "ANX-REJECT")
	require.ErrorIs(t, err, ErrInvitationCodeInvalid)
	var count int64
	require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
	assert.Zero(t, count)
	owner := readRewardUser(t, db, inviter.Id)
	assert.Zero(t, owner.AffQuota)
	assert.Zero(t, owner.AffHistoryQuota)
	assert.Zero(t, owner.AffCount)
}

func TestRegistrationRewardsRollBackWithOuterTransaction(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	bindingFailure := errors.New("binding failed after account creation")
	user := &User{Username: "rollback-invitee"}

	err := db.Transaction(func(tx *gorm.DB) error {
		if err := user.InsertWithTx(tx, inviter.Id); err != nil {
			return err
		}
		return bindingFailure
	})
	require.ErrorIs(t, err, bindingFailure)
	var count int64
	require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
	assert.Zero(t, count)
	owner := readRewardUser(t, db, inviter.Id)
	assert.Zero(t, owner.AffQuota)
	assert.Zero(t, owner.AffHistoryQuota)
	assert.Zero(t, owner.AffCount)
}

func TestRegistrationRewardsRejectDuplicateAccountWithoutCredit(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	first := &User{Username: "duplicate-invitee"}
	require.NoError(t, first.Insert(inviter.Id))
	second := &User{Username: first.Username}
	require.Error(t, second.Insert(inviter.Id))
	owner := readRewardUser(t, db, inviter.Id)
	assert.Equal(t, 50000, owner.AffQuota)
	assert.Equal(t, 50000, owner.AffHistoryQuota)
	assert.Equal(t, 1, owner.AffCount)
}

func TestRegistrationRewardsRespectComplianceGate(t *testing.T) {
	for _, state := range []string{"unconfirmed", "outdated"} {
		t.Run(state, func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			inviter := seedRewardInviter(t, db)
			payment := operation_setting.GetPaymentSetting()
			if state == "unconfirmed" {
				payment.ComplianceConfirmed = false
			} else {
				payment.ComplianceTermsVersion = "outdated"
			}
			user := &User{Username: "gated-invitee"}
			require.NoError(t, user.Insert(inviter.Id))
			assert.Zero(t, readRewardUser(t, db, user.Id).Quota)
			owner := readRewardUser(t, db, inviter.Id)
			assert.Zero(t, owner.AffQuota)
			assert.Zero(t, owner.AffHistoryQuota)
			assert.Zero(t, owner.AffCount)

			// Confirming later must not turn a finalization retry into a reward.
			payment.ComplianceConfirmed = true
			payment.ComplianceTermsVersion = operation_setting.CurrentComplianceTermsVersion
			user.FinishInsert(inviter.Id)
			user.FinalizeOAuthUserCreation(inviter.Id)
			assert.Zero(t, readRewardUser(t, db, user.Id).Quota)
			assert.Zero(t, readRewardUser(t, db, inviter.Id).AffQuota)
		})
	}
}

func TestRegistrationRewardsRejectMissingInviter(t *testing.T) {
	for _, inviterReward := range []int{0, 50000} {
		t.Run(strconv.Itoa(inviterReward), func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			common.QuotaForInviter = inviterReward
			user := &User{Username: "missing-inviter"}
			require.Error(t, user.Insert(987654))
			var count int64
			require.NoError(t, db.Model(&User{}).Count(&count).Error)
			assert.Zero(t, count)
		})
	}
}

func TestRegistrationRewardsEnforceAffiliateCeilings(t *testing.T) {
	for _, column := range []string{"aff_quota", "aff_history", "aff_count"} {
		for _, atLimit := range []bool{false, true} {
			name := column + "/exact-ceiling"
			if atLimit {
				name = column + "/overflow"
			}
			t.Run(name, func(t *testing.T) {
				db := useRegistrationRewardDB(t)
				inviter := seedRewardInviter(t, db)
				increment := common.QuotaForInviter
				if column == "aff_count" {
					increment = 1
				}
				initial := common.MaxQuota - 1 - increment
				if atLimit {
					initial++
				}
				require.NoError(t, db.Model(inviter).Update(column, initial).Error)
				user := &User{Username: "bounded-invitee"}
				err := user.Insert(inviter.Id)
				if atLimit {
					require.Error(t, err)
					var count int64
					require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
					assert.Zero(t, count)
				} else {
					require.NoError(t, err)
				}
				var stored int
				require.NoError(t, db.Model(&User{}).Where("id = ?", inviter.Id).Select(column).Scan(&stored).Error)
				if atLimit {
					assert.Equal(t, initial, stored)
				} else {
					assert.Equal(t, common.MaxQuota-1, stored)
				}
			})
		}
	}
}

func TestRegistrationRewardsRollbackCodeAndReferrerAtWalletCeiling(t *testing.T) {
	for _, overflow := range []bool{false, true} {
		name := "exact-ceiling"
		if overflow {
			name = "overflow"
		}
		t.Run(name, func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			inviter := seedRewardInviter(t, db)
			common.QuotaForNewUser = common.MaxQuota - 1 - common.QuotaForInvitee - 2500
			if overflow {
				common.QuotaForNewUser++
			}
			code := seedInvitationCode(t, db, "ANX-CEILNG", 2500, InvitationCodeStatusActive)
			user := &User{Username: "ceiling-invitee"}
			_, err := RegisterUserWithInvitationCode(user, inviter.Id, code.Code)
			var storedCode InvitationCode
			require.NoError(t, db.First(&storedCode, code.Id).Error)
			owner := readRewardUser(t, db, inviter.Id)
			if overflow {
				require.ErrorIs(t, err, ErrTopUpQuotaLimitExceeded)
				assert.Equal(t, InvitationCodeStatusActive, storedCode.Status)
				assert.Zero(t, storedCode.UsedBy)
				assert.Zero(t, storedCode.UsedAt)
				assert.Zero(t, owner.AffQuota)
				assert.Zero(t, owner.AffHistoryQuota)
				assert.Zero(t, owner.AffCount)
				var count int64
				require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
				assert.Zero(t, count)
			} else {
				require.NoError(t, err)
				assert.Equal(t, common.MaxQuota-1, readRewardUser(t, db, user.Id).Quota)
				assert.Equal(t, InvitationCodeStatusUsed, storedCode.Status)
				assert.Equal(t, 50000, owner.AffQuota)
			}
		})
	}
}

func TestRegistrationRewardsRejectInvalidAmounts(t *testing.T) {
	cases := []struct {
		name    string
		new     int
		invitee int
		inviter int
	}{
		{"negative signup", -1, 10000, 50000},
		{"overflow signup", common.MaxQuota, 10000, 50000},
		{"negative invitee", 0, -1, 50000},
		{"overflow invitee", 0, common.MaxQuota, 50000},
		{"negative inviter", 0, 10000, -1},
		{"overflow inviter", 0, 10000, common.MaxQuota},
		{"combined wallet overflow", common.MaxQuota - 10000, 10000, 50000},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			inviter := seedRewardInviter(t, db)
			common.QuotaForNewUser, common.QuotaForInvitee, common.QuotaForInviter = tc.new, tc.invitee, tc.inviter
			user := &User{Username: "invalid-reward"}
			require.Error(t, user.Insert(inviter.Id))
			var count int64
			require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
			assert.Zero(t, count)
			owner := readRewardUser(t, db, inviter.Id)
			assert.Zero(t, owner.AffQuota)
			assert.Zero(t, owner.AffHistoryQuota)
			assert.Zero(t, owner.AffCount)
		})
	}
}

func TestRegistrationRewardsPropagateCreditWriteFailure(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	creditFailure := errors.New("referral credit write failed")
	const callback = "test:fail_referral_credit"
	require.NoError(t, db.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "users" {
			tx.AddError(creditFailure)
		}
	}))
	t.Cleanup(func() { _ = db.Callback().Update().Remove(callback) })

	user := &User{Username: "credit-failed-invitee"}
	require.ErrorIs(t, user.Insert(inviter.Id), creditFailure)
	var count int64
	require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
	assert.Zero(t, count)
	owner := readRewardUser(t, db, inviter.Id)
	assert.Zero(t, owner.AffQuota)
	assert.Zero(t, owner.AffHistoryQuota)
	assert.Zero(t, owner.AffCount)
}

func TestRegistrationRewardsWithoutReferralGiveNoBonus(t *testing.T) {
	db := useRegistrationRewardDB(t)
	user := &User{Username: "unreferred-user"}
	require.NoError(t, user.Insert(0))
	stored := readRewardUser(t, db, user.Id)
	assert.Zero(t, stored.Quota)
	assert.Zero(t, stored.InviterId)
}

func TestRegistrationRewardsConcurrentInvitationHasOneWinner(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	code := seedInvitationCode(t, db, "ANX-RACING", 2500, InvitationCodeStatusActive)
	const attempts = 8
	start := make(chan struct{})
	results := make(chan error, attempts)
	var wg sync.WaitGroup
	for i := range attempts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			user := &User{Username: "race-invitee-" + strconv.Itoa(i)}
			_, err := RegisterUserWithInvitationCode(user, inviter.Id, code.Code)
			results <- err
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	winners := 0
	for err := range results {
		if err == nil {
			winners++
		}
	}
	require.Equal(t, 1, winners)
	var count int64
	require.NoError(t, db.Model(&User{}).Where("inviter_id = ?", inviter.Id).Count(&count).Error)
	assert.EqualValues(t, 1, count)
	owner := readRewardUser(t, db, inviter.Id)
	assert.Equal(t, 50000, owner.AffQuota)
	assert.Equal(t, 50000, owner.AffHistoryQuota)
	assert.Equal(t, 1, owner.AffCount)
	var storedCode InvitationCode
	require.NoError(t, db.First(&storedCode, code.Id).Error)
	assert.Equal(t, InvitationCodeStatusUsed, storedCode.Status)
	assert.Equal(t, 12500, readRewardUser(t, db, storedCode.UsedBy).Quota)
}

func TestReferralRewardStopsAtInviteLimit(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	common.QuotaForInvitee = 0
	common.QuotaForInviter = 50000

	for i := range common.MaxInviteCountPerUser {
		user := &User{Username: fmt.Sprintf("invite-cap-%d", i)}
		require.NoError(t, user.Insert(inviter.Id))
	}
	owner := readRewardUser(t, db, inviter.Id)
	require.Equal(t, common.MaxInviteCountPerUser, owner.AffCount)
	rewarded := owner.AffQuota

	overflow := &User{Username: "invite-cap-overflow"}
	require.NoError(t, overflow.Insert(inviter.Id))
	stored := readRewardUser(t, db, overflow.Id)
	assert.Zero(t, stored.InviterId)
	owner = readRewardUser(t, db, inviter.Id)
	assert.Equal(t, common.MaxInviteCountPerUser, owner.AffCount)
	assert.Equal(t, rewarded, owner.AffQuota)
}
