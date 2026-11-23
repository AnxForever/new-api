package controller

import (
	"os"
	"testing"

	"github.com/QuantumNous/new-api/model"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestVoiceCharacterSchemaDatabaseMatrix verifies the new tables on every
// supported database: fresh migration, idempotent re-run, name lookup across
// case and spacing, upsert on save, and the unique binding index.
func TestVoiceCharacterSchemaDatabaseMatrix(t *testing.T) {
	for _, engine := range []struct{ name, env string }{
		{"sqlite", ""}, {"mysql", "TEST_MYSQL_DSN"}, {"postgres", "TEST_POSTGRES_DSN"},
	} {
		t.Run(engine.name, func(t *testing.T) {
			dsn := os.Getenv(engine.env)
			if engine.env != "" && dsn == "" {
				t.Skip("set " + engine.env + " to a disposable loopback database")
			}
			db, _ := newAuditTestDatabase(t, engine.name, dsn)
			previousDB := model.DB
			model.DB = db
			t.Cleanup(func() { model.DB = previousDB })

			require.NoError(t, db.AutoMigrate(&model.VoiceProfile{}, &model.VoiceCharacter{}))

			first := &model.VoiceCharacter{
				Id:            "matrix-xia",
				UserId:        7,
				Name:          "小夏",
				VoiceId:       "Sarah",
				Group:         model.OfficialCloneGroup,
				Model:         "eleven-v4",
				Settings:      `{"stability":0.35}`,
				Effects:       `{"environment_id":"hall"}`,
				DictionaryIds: `["dict-abc"]`,
			}
			require.NoError(t, model.SaveVoiceCharacter(first))

			// The second startup migration must be a no-op that keeps rows.
			require.NoError(t, db.AutoMigrate(&model.VoiceProfile{}, &model.VoiceCharacter{}))
			stored, err := model.GetVoiceCharacterByName(7, model.OfficialCloneGroup, "  XIA  SUMMERS ")
			require.NoError(t, err)
			assert.Nil(t, stored, "a different name must not resolve")

			stored, err = model.GetVoiceCharacterByName(7, model.OfficialCloneGroup, "小夏")
			require.NoError(t, err)
			require.NotNil(t, stored)
			assert.Equal(t, "Sarah", stored.VoiceId)
			assert.JSONEq(t, `{"stability":0.35}`, stored.Settings)
			assert.JSONEq(t, `{"environment_id":"hall"}`, stored.Effects)
			assert.JSONEq(t, `["dict-abc"]`, stored.DictionaryIds)

			// Saving the same name again updates the row instead of adding one.
			update := &model.VoiceCharacter{
				Id:            "matrix-xia-second",
				UserId:        7,
				Name:          "小夏",
				VoiceId:       "Bella",
				Group:         model.OfficialCloneGroup,
				Model:         "eleven-v4",
				Settings:      `{"stability":0.6}`,
				Effects:       `{}`,
				DictionaryIds: `[]`,
			}
			require.NoError(t, model.SaveVoiceCharacter(update))
			assert.Equal(t, "matrix-xia", update.Id)

			all, err := model.ListVoiceCharacters(7)
			require.NoError(t, err)
			require.Len(t, all, 1)
			assert.Equal(t, "Bella", all[0].VoiceId)
			assert.JSONEq(t, `{"stability":0.6}`, all[0].Settings)

			// The unique index is the backstop for concurrent saves.
			duplicate := &model.VoiceCharacter{
				Id:      "matrix-duplicate",
				UserId:  7,
				Name:    "小夏",
				NameKey: model.VoiceCharacterNameKey("小夏"),
				VoiceId: "Bella",
				Group:   model.OfficialCloneGroup,
			}
			require.Error(t, db.Create(duplicate).Error)

			deleted, err := model.DeleteVoiceCharacter(7, "matrix-xia")
			require.NoError(t, err)
			assert.True(t, deleted)
			deleted, err = model.DeleteVoiceCharacter(7, "matrix-xia")
			require.NoError(t, err)
			assert.False(t, deleted)
		})
	}
}
