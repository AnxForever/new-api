package model

import (
	"errors"
	"fmt"
	"strconv"
	"sync"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func useRegistrationRewardDB(t *testing.T) *gorm.DB {
	t.Helper()
	db := useRegistrationDB(t)
	require.NoError(t, db.Where("1 = 1").Delete(&Log{}).Error)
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
			var logCount int64
			require.NoError(t, db.Model(&Log{}).Count(&logCount).Error)
			assert.Zero(t, logCount)
		})
	}
}

func TestRegistrationRewardsRejectMissingInviter(t *testing.T) {
	for _, inviterReward := range []int{0, 50000} {
		t.Run(strconv.Itoa(inviterReward), func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			common.QuotaForInviter = inviterReward
			user := &User{Username: "missing-inviter"}
			require.ErrorIs(t, user.Insert(987654), gorm.ErrRecordNotFound)
			var count int64
			require.NoError(t, db.Model(&User{}).Count(&count).Error)
			assert.Zero(t, count)
		})
	}
}

func TestRegistrationRewardsEnforceAffiliateCeilings(t *testing.T) {
	for _, column := range []string{"aff_quota", "aff_history"} {
		for _, atLimit := range []bool{false, true} {
			name := column + "/exact-ceiling"
			if atLimit {
				name = column + "/overflow"
			}
			t.Run(name, func(t *testing.T) {
				db := useRegistrationRewardDB(t)
				inviter := seedRewardInviter(t, db)
				increment := common.QuotaForInviter
				initial := common.MaxWalletQuota - increment
				if atLimit {
					initial++
				}
				require.NoError(t, db.Model(inviter).Update(column, initial).Error)
				user := &User{Username: "bounded-invitee"}
				err := user.Insert(inviter.Id)
				if atLimit {
					require.ErrorIs(t, err, ErrTopUpQuotaLimitExceeded)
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
					assert.Equal(t, common.MaxWalletQuota, stored)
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
			common.QuotaForNewUser = common.MaxWalletQuota - common.QuotaForInvitee - 2500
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
				assert.Equal(t, common.MaxWalletQuota, readRewardUser(t, db, user.Id).Quota)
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
		{"overflow signup", common.MaxWalletQuota, 10000, 50000},
		{"negative invitee", 0, -1, 50000},
		{"overflow invitee", 0, common.MaxWalletQuota, 50000},
		{"negative inviter", 0, 10000, -1},
		{"overflow inviter", 0, 10000, common.MaxWalletQuota},
		{"combined wallet overflow", common.MaxWalletQuota - 10000 + 1, 10000, 50000},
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
	for _, rewards := range []struct {
		name    string
		invitee int
		inviter int
	}{
		{"both", 10000, 50000},
		{"invitee only", 10000, 0},
		{"inviter only", 0, 50000},
	} {
		for _, path := range []string{"password", "invitation", "oauth"} {
			t.Run(rewards.name+"/"+path, func(t *testing.T) {
				db := useRegistrationRewardDB(t)
				inviter := seedRewardInviter(t, db)
				common.QuotaForNewUser = 1000
				common.QuotaForInvitee, common.QuotaForInviter = rewards.invitee, rewards.inviter

				for i := range common.MaxInviteCountPerUser + 1 {
					user := &User{Username: fmt.Sprintf("invite-cap-%d", i)}
					switch path {
					case "password":
						require.NoError(t, user.Insert(inviter.Id))
					case "invitation":
						code := seedInvitationCode(t, db, fmt.Sprintf("ANX-CAP-%d", i), 0, InvitationCodeStatusActive)
						_, err := RegisterUserWithInvitationCode(user, inviter.Id, code.Code)
						require.NoError(t, err)
						var storedCode InvitationCode
						require.NoError(t, db.First(&storedCode, code.Id).Error)
						assert.Equal(t, InvitationCodeStatusUsed, storedCode.Status)
						assert.Equal(t, user.Id, storedCode.UsedBy)
					case "oauth":
						require.NoError(t, db.Transaction(func(tx *gorm.DB) error {
							return user.InsertWithTx(tx, inviter.Id)
						}))
						user.FinalizeOAuthUserCreation(inviter.Id)
					}
					stored := readRewardUser(t, db, user.Id)
					if i < common.MaxInviteCountPerUser {
						assert.Equal(t, 1000+rewards.invitee, stored.Quota)
						assert.Equal(t, inviter.Id, stored.InviterId)
					} else {
						assert.Equal(t, 1000, stored.Quota)
						assert.Zero(t, stored.InviterId)
						var logs []Log
						require.NoError(t, db.Where("user_id = ?", user.Id).Find(&logs).Error)
						require.Len(t, logs, 1)
						assert.Equal(t, "New user sign-up bonus "+logger.FormatQuota(1000), logs[0].Content)
					}
					assert.Equal(t, stored.Quota, user.Quota)
					assert.Equal(t, stored.InviterId, user.InviterId)
				}
				owner := readRewardUser(t, db, inviter.Id)
				assert.Equal(t, common.MaxInviteCountPerUser, owner.AffCount)
				assert.Equal(t, common.MaxInviteCountPerUser*rewards.inviter, owner.AffQuota)
				assert.Equal(t, common.MaxInviteCountPerUser*rewards.inviter, owner.AffHistoryQuota)
				var logCount int64
				require.NoError(t, db.Model(&Log{}).Where("user_id = ?", inviter.Id).Count(&logCount).Error)
				if rewards.inviter > 0 {
					assert.EqualValues(t, common.MaxInviteCountPerUser, logCount)
				} else {
					assert.Zero(t, logCount)
				}
			})
		}
	}
}

func TestRegistrationRewardsConcurrentLastSlot(t *testing.T) {
	for _, inviterQuota := range []int{0, 50000} {
		t.Run(strconv.Itoa(inviterQuota), func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			inviter := seedRewardInviter(t, db)
			common.QuotaForNewUser = 1000
			common.QuotaForInviter = inviterQuota
			require.NoError(t, db.Model(inviter).Update("aff_count", common.MaxInviteCountPerUser-1).Error)
			const attempts = 4
			start := make(chan struct{})
			results := make(chan error, attempts)
			var wg sync.WaitGroup
			for i := range attempts {
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					user := &User{Username: fmt.Sprintf("last-slot-%d", i)}
					results <- db.Transaction(func(tx *gorm.DB) error {
						return user.InsertWithTx(tx, inviter.Id)
					})
				}()
			}
			close(start)
			wg.Wait()
			close(results)
			for err := range results {
				require.NoError(t, err)
			}
			var users []User
			require.NoError(t, db.Where("id <> ?", inviter.Id).Find(&users).Error)
			require.Len(t, users, attempts)
			rewarded := 0
			for _, user := range users {
				if user.InviterId == inviter.Id {
					rewarded++
					assert.Equal(t, 11000, user.Quota)
				} else {
					assert.Zero(t, user.InviterId)
					assert.Equal(t, 1000, user.Quota)
				}
			}
			assert.Equal(t, 1, rewarded)
			owner := readRewardUser(t, db, inviter.Id)
			assert.Equal(t, common.MaxInviteCountPerUser, owner.AffCount)
			assert.Equal(t, inviterQuota, owner.AffQuota)
			assert.Equal(t, inviterQuota, owner.AffHistoryQuota)
		})
	}
}

func TestRegistrationRewardsZeroRewardsDoNotConsumeSlots(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	common.QuotaForInvitee, common.QuotaForInviter = 0, 0
	for i := range common.MaxInviteCountPerUser + 1 {
		user := &User{Username: fmt.Sprintf("zero-reward-%d", i)}
		require.NoError(t, user.Insert(inviter.Id))
		assert.Equal(t, inviter.Id, readRewardUser(t, db, user.Id).InviterId)
	}
	owner := readRewardUser(t, db, inviter.Id)
	assert.Zero(t, owner.AffCount)
	assert.Zero(t, owner.AffQuota)
	assert.Zero(t, owner.AffHistoryQuota)
}

func TestRegistrationRewardsLogsUseCommittedAmounts(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	common.QuotaForNewUser = 1000
	user := &User{Username: "logged-reward"}
	require.NoError(t, db.Transaction(func(tx *gorm.DB) error {
		return user.InsertWithTx(tx, inviter.Id)
	}))
	common.QuotaForNewUser, common.QuotaForInvitee, common.QuotaForInviter = 2000, 20000, 100000
	operation_setting.GetPaymentSetting().ComplianceConfirmed = false
	user.FinalizeOAuthUserCreation(987654)
	user.FinishInsert(inviter.Id)
	var logs []Log
	require.NoError(t, db.Order("id").Find(&logs).Error)
	require.Len(t, logs, 3)
	assert.Equal(t, user.Id, logs[0].UserId)
	assert.Equal(t, "New user sign-up bonus "+logger.FormatQuota(1000), logs[0].Content)
	assert.Equal(t, user.Id, logs[1].UserId)
	assert.Equal(t, "Invitation code bonus "+logger.FormatQuota(10000), logs[1].Content)
	assert.Equal(t, inviter.Id, logs[2].UserId)
	assert.Equal(t, "Bonus for inviting a user "+logger.FormatQuota(50000), logs[2].Content)
}

func TestRegistrationRewardsRollbackAndReuseDoNotLogStaleAwards(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	common.QuotaForNewUser = 1000
	user := &User{Username: "reused-reward"}
	rollback := errors.New("registration rolled back")
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := user.InsertWithTx(tx, inviter.Id); err != nil {
			return err
		}
		return rollback
	})
	require.ErrorIs(t, err, rollback)
	// SQLite may reuse the rolled-back ID for a different account.
	replacement := &User{Id: user.Id, Username: "replacement", AffCode: "replacement-code"}
	require.NoError(t, db.Create(replacement).Error)
	user.FinalizeOAuthUserCreation(inviter.Id)
	var logCount int64
	require.NoError(t, db.Model(&Log{}).Count(&logCount).Error)
	assert.Zero(t, logCount)

	user.Id = 0
	require.NoError(t, db.Model(inviter).Update("aff_count", common.MaxInviteCountPerUser).Error)
	require.NoError(t, user.Insert(inviter.Id))
	assert.Equal(t, 1000, readRewardUser(t, db, user.Id).Quota)
	var logs []Log
	require.NoError(t, db.Find(&logs).Error)
	require.Len(t, logs, 1)
	assert.Equal(t, user.Id, logs[0].UserId)
	assert.Equal(t, "New user sign-up bonus "+logger.FormatQuota(1000), logs[0].Content)
}

func TestRegistrationRewardsRollBackAtOAuthBindingFailure(t *testing.T) {
	db := useRegistrationRewardDB(t)
	require.NoError(t, db.AutoMigrate(&UserOAuthBinding{}))
	require.NoError(t, db.Where("1 = 1").Delete(&UserOAuthBinding{}).Error)
	inviter := seedRewardInviter(t, db)
	require.NoError(t, CreateUserOAuthBinding(&UserOAuthBinding{
		UserId: inviter.Id, ProviderId: 1, ProviderUserId: "already-bound",
	}))
	user := &User{Username: "oauth-rollback"}
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := user.InsertWithTx(tx, inviter.Id); err != nil {
			return err
		}
		return CreateUserOAuthBindingWithTx(tx, &UserOAuthBinding{
			UserId: user.Id, ProviderId: 1, ProviderUserId: "already-bound",
		})
	})
	require.ErrorContains(t, err, "already bound")
	var count int64
	require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
	assert.Zero(t, count)
	owner := readRewardUser(t, db, inviter.Id)
	assert.Zero(t, owner.AffCount)
	assert.Zero(t, owner.AffQuota)
	assert.Zero(t, owner.AffHistoryQuota)
	require.NoError(t, db.Model(&UserOAuthBinding{}).Count(&count).Error)
	assert.EqualValues(t, 1, count)
	require.NoError(t, db.Model(&Log{}).Count(&count).Error)
	assert.Zero(t, count)
}

func TestRegistrationRewardsPropagateCapLookupFailure(t *testing.T) {
	db := useRegistrationRewardDB(t)
	inviter := seedRewardInviter(t, db)
	require.NoError(t, db.Model(inviter).Update("aff_count", common.MaxInviteCountPerUser).Error)
	lookupFailure := errors.New("referral cap lookup failed")
	const callback = "test:fail_referral_cap_lookup"
	require.NoError(t, db.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "users" {
			tx.AddError(lookupFailure)
		}
	}))
	t.Cleanup(func() { _ = db.Callback().Query().Remove(callback) })
	user := &User{Username: "lookup-failed"}
	require.ErrorIs(t, user.Insert(inviter.Id), lookupFailure)
	require.NoError(t, db.Callback().Query().Remove(callback))
	var count int64
	require.NoError(t, db.Model(&User{}).Where("username = ?", user.Username).Count(&count).Error)
	assert.Zero(t, count)
	owner := readRewardUser(t, db, inviter.Id)
	assert.Equal(t, common.MaxInviteCountPerUser, owner.AffCount)
	assert.Zero(t, owner.AffQuota)
	assert.Zero(t, owner.AffHistoryQuota)
}

func TestRegistrationRewardsMissingInviterWithZeroRewards(t *testing.T) {
	db := useRegistrationRewardDB(t)
	common.QuotaForInvitee, common.QuotaForInviter = 0, 0
	user := &User{Username: "zero-missing"}
	require.ErrorIs(t, user.Insert(987654), gorm.ErrRecordNotFound)
	var count int64
	require.NoError(t, db.Model(&User{}).Count(&count).Error)
	assert.Zero(t, count)
}

func TestTransferAffiliateRewardBoundaries(t *testing.T) {
	const gift = 301125
	for _, tc := range []struct {
		name      string
		quota     int
		transfer  int
		wantError bool
		wantLimit bool
	}{
		{"one gift", 700, gift, false, false},
		{"smallest positive", 700, 1, false, false},
		{"zero", 700, 0, true, false},
		{"negative", 700, -1, true, false},
		{"insufficient", 700, gift + 1, true, false},
		{"exact wallet ceiling", common.MaxWalletQuota - gift, gift, false, false},
		{"wallet overflow", common.MaxWalletQuota - gift + 1, gift, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := useRegistrationRewardDB(t)
			useUserCacheMiniRedis(t)
			inviter := seedRewardInviter(t, db)
			// A manual goodwill gift must not manufacture a rewarded referral.
			require.NoError(t, db.Model(inviter).Updates(map[string]interface{}{
				"quota": tc.quota, "aff_quota": gift, "aff_history": gift,
			}).Error)
			cachedUser := readRewardUser(t, db, inviter.Id)
			require.NoError(t, populateUserCache(cachedUser))
			user := &User{Id: inviter.Id}
			err := user.TransferAffQuotaToQuota(tc.transfer)
			if tc.wantLimit {
				require.ErrorIs(t, err, ErrTopUpQuotaLimitExceeded)
			} else if tc.wantError {
				require.Error(t, err)
			} else {
				require.NoError(t, err)
			}
			owner := readRewardUser(t, db, inviter.Id)
			if tc.wantError {
				assert.Equal(t, tc.quota, owner.Quota)
				assert.Equal(t, gift, owner.AffQuota)
			} else {
				assert.Equal(t, tc.quota+tc.transfer, owner.Quota)
				assert.Equal(t, gift-tc.transfer, owner.AffQuota)
				if tc.transfer == gift {
					require.Error(t, user.TransferAffQuotaToQuota(gift))
					assert.Equal(t, owner.Quota, readRewardUser(t, db, inviter.Id).Quota)
				}
			}
			assert.Equal(t, gift, owner.AffHistoryQuota)
			assert.Zero(t, owner.AffCount)
			cached, err := cacheGetUserBase(inviter.Id)
			require.NoError(t, err)
			assert.Equal(t, owner.Quota, cached.Quota, "committed transfers must be usable before returning; failures must not credit cache")
		})
	}
}

func TestTransferAffiliateRewardWriteFailureDoesNotCreditCache(t *testing.T) {
	db := useRegistrationRewardDB(t)
	useUserCacheMiniRedis(t)
	inviter := seedRewardInviter(t, db)
	require.NoError(t, db.Model(inviter).Update("aff_quota", 301125).Error)
	require.NoError(t, populateUserCache(*inviter))
	writeFailure := errors.New("affiliate transfer write failed")
	const callback = "test:fail_affiliate_transfer"
	require.NoError(t, db.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "users" {
			tx.AddError(writeFailure)
		}
	}))
	t.Cleanup(func() { _ = db.Callback().Update().Remove(callback) })

	require.ErrorIs(t, inviter.TransferAffQuotaToQuota(301125), writeFailure)
	stored := readRewardUser(t, db, inviter.Id)
	assert.Equal(t, 700, stored.Quota)
	assert.Equal(t, 301125, stored.AffQuota)
	cached, err := cacheGetUserBase(inviter.Id)
	require.NoError(t, err)
	assert.Equal(t, 700, cached.Quota)
}
