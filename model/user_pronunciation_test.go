package model

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func usePronunciationDictDB(t *testing.T) {
	t.Helper()
	db := useRegistrationDB(t)
	require.NoError(t, db.AutoMigrate(&UserPronunciationDict{}))
	require.NoError(t, db.Where("1 = 1").Delete(&UserPronunciationDict{}).Error)
}

func TestPronunciationDictLookupsStayInsideTheOwner(t *testing.T) {
	usePronunciationDictDB(t)
	mine := &UserPronunciationDict{UserId: 7, DictId: "dict-a", Name: "mine", Rules: "[]", RuleCount: 1}
	theirs := &UserPronunciationDict{UserId: 8, DictId: "dict-b", Name: "theirs", Rules: "[]", RuleCount: 1}
	require.NoError(t, CreateUserPronunciationDict(mine))
	require.NoError(t, CreateUserPronunciationDict(theirs))

	found, err := GetUserPronunciationDict(7, mine.Id)
	require.NoError(t, err)
	assert.Equal(t, "dict-a", found.DictId)

	_, err = GetUserPronunciationDict(7, theirs.Id)
	require.ErrorIs(t, err, ErrPronunciationDictNotFound)

	require.ErrorIs(t, DeleteUserPronunciationDict(7, theirs.Id), ErrPronunciationDictNotFound)
	require.NoError(t, DeleteUserPronunciationDict(7, mine.Id))
}

func TestVerifyUserPronunciationDictsRefusesForeignIds(t *testing.T) {
	usePronunciationDictDB(t)
	require.NoError(t, CreateUserPronunciationDict(&UserPronunciationDict{UserId: 7, DictId: "own-1", Name: "a", Rules: "[]"}))
	require.NoError(t, CreateUserPronunciationDict(&UserPronunciationDict{UserId: 7, DictId: "own-2", Name: "b", Rules: "[]"}))
	require.NoError(t, CreateUserPronunciationDict(&UserPronunciationDict{UserId: 8, DictId: "other", Name: "c", Rules: "[]"}))

	require.NoError(t, VerifyUserPronunciationDicts(7, nil))
	require.NoError(t, VerifyUserPronunciationDicts(7, []string{"own-1"}))
	require.NoError(t, VerifyUserPronunciationDicts(7, []string{"own-1", "own-2"}))

	require.ErrorIs(t, VerifyUserPronunciationDicts(7, []string{"other"}), ErrPronunciationDictForbidden)
	// One foreign id in the list is enough: the others must not be applied
	// while the request looks half-authorized.
	require.ErrorIs(t, VerifyUserPronunciationDicts(7, []string{"own-1", "other"}), ErrPronunciationDictForbidden)
	require.ErrorIs(t, VerifyUserPronunciationDicts(7, []string{"missing"}), ErrPronunciationDictForbidden)
}

func TestUpdateUserPronunciationDictKeepsTheOwner(t *testing.T) {
	usePronunciationDictDB(t)
	record := &UserPronunciationDict{UserId: 7, DictId: "dict-a", Name: "旧名字", Rules: `[{"string_to_replace":"GPT"}]`, RuleCount: 1}
	require.NoError(t, CreateUserPronunciationDict(record))

	require.NoError(t, UpdateUserPronunciationDict(record.Id, "新名字", `[{"string_to_replace":"SQL","type":"alias","alias":"sequel"}]`, 1))

	stored, err := GetUserPronunciationDict(7, record.Id)
	require.NoError(t, err)
	assert.Equal(t, "新名字", stored.Name)
	assert.Equal(t, 1, stored.RuleCount)
	assert.Contains(t, stored.Rules, "sequel")
	assert.Equal(t, 7, stored.UserId)
}
