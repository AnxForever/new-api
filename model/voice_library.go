package model

import (
	"errors"
	"sync"

	"gorm.io/gorm"
)

// Community voices from the ElevenLabs shared library become ordinary account
// voices once added, which is why the pool is curated: every entry spends one
// of the thirty voice slots that user clones also need. The adapter keeps a
// reserve for clones and the site keeps this table, so an idle voice can be
// removed again without losing the knowledge that it was chosen before.
const (
	VoiceLibraryActive  = "active"
	VoiceLibraryRemoved = "removed"

	// VoiceLibraryMaxItems bounds what one site can curate; the account slot
	// limit is the real ceiling, this only stops a runaway loop.
	VoiceLibraryMaxItems = 16
	// A voice nobody used for a day may be evicted to make room; anything
	// fresher might still be in someone's picker.
	VoiceLibraryIdleForEvict = 24 * 60 * 60
	voiceLibraryTouchWindow  = 60 * 60
)

var (
	ErrVoiceLibraryNotFound = errors.New("没有这个共享音色，请刷新页面后再试")
	ErrVoiceLibraryExists   = errors.New("这个音色已经在音色池里了")
	ErrVoiceLibraryFull     = errors.New("音色池已经满了：先移出几个不用的共享音色，再加新的")
	ErrVoiceLibraryNoEvict  = errors.New("官方账号的音色位满了，而且池子里的音色最近都还在用：先移出一个不用的共享音色，或者删掉一个官方克隆")
)

type VoiceLibraryItem struct {
	Id            int    `json:"id" gorm:"primaryKey"`
	SharedVoiceId string `json:"shared_voice_id" gorm:"type:varchar(64);uniqueIndex;not null"`
	// VoiceId is the id the account knows the voice by. The upstream returns
	// the shared id today, but the two are separate concepts and speech
	// tracking must match what clients actually send.
	VoiceId       string `json:"voice_id" gorm:"type:varchar(64);not null;default:'';index"`
	PublicOwnerId string `json:"public_owner_id" gorm:"type:varchar(96);not null"`
	Name          string `json:"name" gorm:"type:varchar(160)"`
	Language      string `json:"language" gorm:"type:varchar(16)"`
	Gender        string `json:"gender" gorm:"type:varchar(16)"`
	Accent        string `json:"accent" gorm:"type:varchar(32)"`
	UseCase       string `json:"use_case" gorm:"type:varchar(32)"`
	Description   string `json:"description" gorm:"type:text"`
	PreviewUrl    string `json:"preview_url" gorm:"type:text"`
	ImageUrl      string `json:"image_url" gorm:"type:text"`
	Status        string `json:"status" gorm:"type:varchar(16);not null;default:active;index"`
	AddedBy       int    `json:"added_by" gorm:"not null;default:0"`
	CreatedAt     int64  `json:"created_at" gorm:"autoCreateTime"`
	LastUsedAt    int64  `json:"last_used_at" gorm:"not null;default:0"`
	RemovedAt     int64  `json:"removed_at" gorm:"not null;default:0"`
}

func (VoiceLibraryItem) TableName() string {
	return "voice_library_items"
}

func ListVoiceLibraryItems() ([]VoiceLibraryItem, error) {
	var items []VoiceLibraryItem
	err := DB.Order("status ASC, last_used_at DESC, id DESC").Find(&items).Error
	return items, err
}

// GetActiveVoiceLibraryItem finds the pool entry for a voice the account now
// has; speech tracking uses it to keep last_used_at honest.
func GetActiveVoiceLibraryItem(sharedVoiceId string) (*VoiceLibraryItem, error) {
	var item VoiceLibraryItem
	err := DB.Where("shared_voice_id = ? AND status = ?", sharedVoiceId, VoiceLibraryActive).First(&item).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &item, nil
}

func CountActiveVoiceLibraryItems() (int64, error) {
	var count int64
	err := DB.Model(&VoiceLibraryItem{}).Where("status = ?", VoiceLibraryActive).Count(&count).Error
	return count, err
}

// SaveVoiceLibraryItem inserts the entry or revives a previously removed one,
// so re-adding a voice keeps its history instead of failing the unique index.
func SaveVoiceLibraryItem(item *VoiceLibraryItem) error {
	var existing VoiceLibraryItem
	err := DB.Where("shared_voice_id = ?", item.SharedVoiceId).First(&existing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return DB.Create(item).Error
	}
	if err != nil {
		return err
	}
	item.Id = existing.Id
	item.CreatedAt = existing.CreatedAt
	return DB.Model(&existing).Updates(map[string]any{
		"voice_id":        item.VoiceId,
		"public_owner_id": item.PublicOwnerId,
		"name":            item.Name,
		"language":        item.Language,
		"gender":          item.Gender,
		"accent":          item.Accent,
		"use_case":        item.UseCase,
		"description":     item.Description,
		"preview_url":     item.PreviewUrl,
		"image_url":       item.ImageUrl,
		"status":          VoiceLibraryActive,
		"added_by":        item.AddedBy,
		"last_used_at":    item.LastUsedAt,
		"removed_at":      0,
	}).Error
}

func MarkVoiceLibraryItemRemoved(id int, now int64) error {
	result := DB.Model(&VoiceLibraryItem{}).Where("id = ?", id).
		Updates(map[string]any{"status": VoiceLibraryRemoved, "removed_at": now})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return ErrVoiceLibraryNotFound
	}
	return nil
}

// poolVoiceIds caches which voices belong to the pool so the speech path can
// skip the write for everything else; a synthesis must not take the write lock
// for a database row it would not change.
var (
	poolVoiceIdsLock sync.Mutex
	poolVoiceIds     map[string]struct{}
	poolVoiceIdsAt   int64
)

const poolVoiceIdsTTL = 60

func poolVoiceMembership(now int64) map[string]struct{} {
	poolVoiceIdsLock.Lock()
	defer poolVoiceIdsLock.Unlock()
	if poolVoiceIds != nil && now-poolVoiceIdsAt < poolVoiceIdsTTL {
		return poolVoiceIds
	}
	ids := map[string]struct{}{}
	var rows []VoiceLibraryItem
	if err := DB.Model(&VoiceLibraryItem{}).Where("status = ?", VoiceLibraryActive).
		Select("voice_id", "shared_voice_id").Find(&rows).Error; err != nil {
		return poolVoiceIds // keep the previous answer rather than empty it
	}
	for _, row := range rows {
		if row.VoiceId != "" {
			ids[row.VoiceId] = struct{}{}
		}
		if row.SharedVoiceId != "" {
			ids[row.SharedVoiceId] = struct{}{}
		}
	}
	poolVoiceIds = ids
	poolVoiceIdsAt = now
	return ids
}

// InvalidateVoiceLibraryCache makes the next speech request re-read the pool.
func InvalidateVoiceLibraryCache() {
	poolVoiceIdsLock.Lock()
	poolVoiceIds = nil
	poolVoiceIdsAt = 0
	poolVoiceIdsLock.Unlock()
}

// TouchVoiceLibraryUsage records that a pool voice was spoken. It is a single
// indexed UPDATE, throttled to one write an hour per voice, and a no-op for
// every voice outside the pool.
func TouchVoiceLibraryUsage(voiceId string, now int64) {
	if voiceId == "" || DB == nil {
		return
	}
	if _, ok := poolVoiceMembership(now)[voiceId]; !ok {
		return
	}
	err := DB.Model(&VoiceLibraryItem{}).
		Where("voice_id = ? AND status = ? AND last_used_at < ?", voiceId, VoiceLibraryActive, now-voiceLibraryTouchWindow).
		Update("last_used_at", now).Error
	if err != nil {
		// Usage tracking must never fail a synthesis.
		_ = err
	}
}

// EvictableVoiceLibraryItem returns the longest idle active entry if it has
// been idle past the threshold; nil means everything is in recent use.
func EvictableVoiceLibraryItem(now int64) (*VoiceLibraryItem, error) {
	var item VoiceLibraryItem
	lastActive := "COALESCE(NULLIF(last_used_at, 0), created_at)"
	err := DB.Where("status = ? AND "+lastActive+" < ?", VoiceLibraryActive, now-VoiceLibraryIdleForEvict).
		Order(lastActive + " ASC, id ASC").
		First(&item).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &item, nil
}
