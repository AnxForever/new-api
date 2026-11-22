package model

import (
	"gorm.io/gorm"
)

// migrateRetireLegacyUserVoices marks the MiniMax-era clones. They are still
// readable on the upstream Vibi account, so listing them offers voices the
// site no longer means to sell, and the picker filled up with dead entries
// nobody could explain.
//
// The predicate is "no engine and no upstream id" rather than a date cut-off.
// Both official paths (cloning on the official account and 搬到官方) write
// VoiceEngineOfficial with an upstream id, and a new third-party clone writes
// VoiceEngineStandard, so only rows written by the retired MiniMax-era code
// can match. That matters because a handful of legacy rows were cloned after
// the first official voice and a date cut-off would have left them listed.
//
// The migration runs inside migrateDB before the server accepts requests, so
// there is no window in which a running old release keeps writing rows the
// predicate would sweep up on the next restart.
func migrateRetireLegacyUserVoices(db *gorm.DB) error {
	if !db.Migrator().HasTable(&UserVoice{}) {
		return nil
	}
	return db.Model(&UserVoice{}).
		Where("(engine IS NULL OR engine = '') AND (upstream_voice_id IS NULL OR upstream_voice_id = '')").
		Update("engine", VoiceEngineRetired).Error
}
