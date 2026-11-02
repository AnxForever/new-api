package model

import (
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/QuantumNous/new-api/common"
)

// useRegistrationDB 为注册、邀请奖励与分组相关用例准备一个独立的 SQLite 库。
// cache=shared 让并发用例里的多个连接看到同一个库，否则每条连接会各自拿到
// 一个独立的 :memory: 实例。
func useRegistrationDB(t *testing.T) *gorm.DB {
	t.Helper()
	previousDB := DB
	previousType := common.MainDatabaseType()

	db, err := gorm.Open(sqlite.Open("file:registration_test?mode=memory&cache=shared"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&User{}, &Log{}))
	// 必须 Unscoped：User 带软删除，普通 Delete 只写 deleted_at，残留行仍占用
	// username 唯一索引，重复运行同一用例时会撞唯一约束。
	require.NoError(t, db.Unscoped().Where("1 = 1").Delete(&User{}).Error)
	require.NoError(t, db.Where("1 = 1").Delete(&Log{}).Error)

	previousLogDB := LOG_DB
	previousQuota := common.QuotaForNewUser
	DB = db
	LOG_DB = db
	common.SetMainDatabaseType(common.DatabaseTypeSQLite)
	common.QuotaForNewUser = 1000
	t.Cleanup(func() {
		DB = previousDB
		LOG_DB = previousLogDB
		common.SetMainDatabaseType(previousType)
		common.QuotaForNewUser = previousQuota
	})
	return db
}
