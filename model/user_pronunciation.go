package model

import (
	"errors"

	"github.com/QuantumNous/new-api/common"

	"gorm.io/gorm"
)

// A pronunciation dictionary is the site's copy of the user's rules. The
// upstream object that applies them lives on the pooled ElevenLabs account and
// the speech adapter keeps one copy per account; DictId is the shared name both
// sides use, so the rules never depend on which account renders a request.
const (
	PronunciationDictMaxPerUser = 10
	PronunciationDictMaxRules   = 100
	PronunciationDictNameRunes  = 40
)

var (
	ErrPronunciationDictNotFound  = errors.New("没有这个发音词典，请刷新页面后再试")
	ErrPronunciationDictTooMany   = errors.New("发音词典最多保存 10 个：先删掉一个不用的，再建新的")
	ErrPronunciationDictBadRules  = errors.New("发音规则至少要有 1 条，最多 100 条")
	ErrPronunciationDictForbidden = errors.New("这个发音词典是别人建的，只有本人能用")
)

type UserPronunciationDict struct {
	Id        int    `json:"id" gorm:"primaryKey"`
	UserId    int    `json:"user_id" gorm:"index;not null"`
	DictId    string `json:"dict_id" gorm:"type:varchar(64);uniqueIndex;not null"`
	Name      string `json:"name" gorm:"type:varchar(64);not null"`
	Rules     string `json:"rules" gorm:"type:text;not null"`
	RuleCount int    `json:"rule_count" gorm:"not null;default:0"`
	CreatedAt int64  `json:"created_at" gorm:"autoCreateTime"`
	UpdatedAt int64  `json:"updated_at" gorm:"autoUpdateTime"`
}

func (UserPronunciationDict) TableName() string {
	return "user_pronunciation_dicts"
}

func ListUserPronunciationDicts(userId int) ([]UserPronunciationDict, error) {
	var records []UserPronunciationDict
	err := DB.Where("user_id = ?", userId).Order("updated_at DESC, id DESC").Find(&records).Error
	return records, err
}

func CountUserPronunciationDicts(userId int) (int64, error) {
	var count int64
	err := DB.Model(&UserPronunciationDict{}).Where("user_id = ?", userId).Count(&count).Error
	return count, err
}

// GetUserPronunciationDict scopes the lookup by owner so an id from another
// account reads as missing instead of as a forbidden-but-existing record.
func GetUserPronunciationDict(userId, id int) (*UserPronunciationDict, error) {
	var record UserPronunciationDict
	err := DB.Where("id = ? AND user_id = ?", id, userId).First(&record).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrPronunciationDictNotFound
	}
	if err != nil {
		return nil, err
	}
	return &record, nil
}

func CreateUserPronunciationDict(record *UserPronunciationDict) error {
	return DB.Create(record).Error
}

func UpdateUserPronunciationDict(id int, name, rules string, ruleCount int) error {
	return DB.Model(&UserPronunciationDict{}).
		Where("id = ?", id).
		Updates(map[string]any{
			"name":       name,
			"rules":      rules,
			"rule_count": ruleCount,
			"updated_at": common.GetTimestamp(),
		}).Error
}

func DeleteUserPronunciationDict(userId, id int) error {
	result := DB.Where("id = ? AND user_id = ?", id, userId).Delete(&UserPronunciationDict{})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 0 {
		return ErrPronunciationDictNotFound
	}
	return nil
}

// VerifyUserPronunciationDicts makes sure every id in the request belongs to
// the caller before the speech request leaves the gateway. Anything else would
// let one account apply another account's rules.
func VerifyUserPronunciationDicts(userId int, dictIds []string) error {
	if len(dictIds) == 0 {
		return nil
	}
	var count int64
	err := DB.Model(&UserPronunciationDict{}).
		Where("user_id = ? AND dict_id IN ?", userId, dictIds).
		Count(&count).Error
	if err != nil {
		return err
	}
	if int(count) != len(dictIds) {
		return ErrPronunciationDictForbidden
	}
	return nil
}
