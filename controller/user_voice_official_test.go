package controller

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	kitdto "github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// fakeOfficialAdapter stands in for the speech adapter's official-clone API.
type fakeOfficialAdapter struct {
	mu               sync.Mutex
	quota            officialCloneQuota
	calls            []string
	createBody       []byte
	createType       string
	restoreName      string
	restoreReply     string
	restoreCode      int
	designBody       []byte
	designCreateBody []byte
	designReply      string
	nextId           int
	speechRoute      string
	speechVoice      string
	accountCode      int
	accountReply     string
	mirrorCode       int
	mirrorReply      string
	mirrorBody       []byte
}

func (f *fakeOfficialAdapter) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	body, _ := io.ReadAll(r.Body)
	f.calls = append(f.calls, r.Method+" "+r.URL.RequestURI())
	w.Header().Set("Content-Type", "application/json")
	path := r.URL.Path
	switch {
	case r.Method == http.MethodPost && path == "/v1/audio/speech":
		var req struct {
			Voice string `json:"voice"`
		}
		_ = common.Unmarshal(body, &req)
		f.speechRoute = r.Header.Get("X-TTS-Route")
		f.speechVoice = req.Voice
		w.Header().Set("Content-Type", "audio/mpeg")
		_, _ = w.Write([]byte("ID3-sample"))
	case r.Method == http.MethodGet && path == "/v1/official-clones/quota":
		payload, _ := common.Marshal(f.quota)
		_, _ = w.Write(payload)
	case r.Method == http.MethodGet && path == "/v1/official-account":
		if f.accountCode != 0 {
			w.WriteHeader(f.accountCode)
		}
		_, _ = w.Write([]byte(f.accountReply))
	case r.Method == http.MethodGet && path == "/v1/official-voices/mirrors":
		if f.mirrorCode != 0 {
			w.WriteHeader(f.mirrorCode)
		}
		_, _ = w.Write([]byte(f.mirrorReply))
	case r.Method == http.MethodPost &&
		(path == "/v1/official-voices/mirrors" || path == "/v1/official-voices/mirrors/remove"):
		f.mirrorBody = body
		if f.mirrorCode != 0 {
			w.WriteHeader(f.mirrorCode)
		}
		if f.mirrorReply != "" {
			_, _ = w.Write([]byte(f.mirrorReply))
			return
		}
		_, _ = w.Write([]byte(`{"voice_id":"site-1","mirrored":true,"mirror_voice_id":"copy-b1"}`))
	case r.Method == http.MethodPost && path == "/v1/official-clones":
		f.createBody = body
		f.createType = r.Header.Get("Content-Type")
		f.nextId++
		f.quota.SlotsUsed++
		f.quota.EditsUsed++
		_, _ = w.Write([]byte(`{"voice_id":"created-` + string(rune('0'+f.nextId)) + `","name":"x"}`))
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/restore"):
		var req struct {
			Name string `json:"name"`
		}
		_ = common.Unmarshal(body, &req)
		f.restoreName = req.Name
		if f.restoreCode != 0 {
			w.WriteHeader(f.restoreCode)
			_, _ = w.Write([]byte(f.restoreReply))
			return
		}
		f.quota.SlotsUsed++
		f.quota.EditsUsed++
		_, _ = w.Write([]byte(`{"voice_id":"restored-upstream"}`))
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/stow"):
		f.quota.SlotsUsed--
		_, _ = w.Write([]byte(`{"ok":true}`))
	case r.Method == http.MethodDelete && strings.HasPrefix(path, "/v1/official-clones/"):
		_, _ = w.Write([]byte(`{"ok":true}`))
	case r.Method == http.MethodPost && path == "/v1/text-to-voice":
		// One-sentence voice design: saving a preview creates an account voice.
		f.designCreateBody = body
		f.quota.SlotsUsed++
		f.quota.EditsUsed++
		_, _ = w.Write([]byte(`{"voice_id":"designed-voice"}`))
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/remix"):
		_, _ = w.Write([]byte(`{"previews":[{"generated_voice_id":"remixed-1","audio_base_64":"AAA"}]}`))
	case r.Method == http.MethodPost && path == "/v1/text-to-voice/design":
		f.designBody = body
		if f.designReply != "" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(f.designReply))
			return
		}
		_, _ = w.Write([]byte(`{"previews":[{"generated_voice_id":"designed-1","audio_base_64":"AAA"}]}`))
	default:
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":{"message":"not found","code":"bad_request"}}`))
	}
}

func (f *fakeOfficialAdapter) callsWith(prefix string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	matched := []string{}
	for _, call := range f.calls {
		if strings.HasPrefix(call, prefix) {
			matched = append(matched, call)
		}
	}
	return matched
}

type officialCloneNotice struct {
	userId  int
	kind    string
	content string
}

func setupOfficialCloneTest(t *testing.T, quota officialCloneQuota) (*gorm.DB, *fakeOfficialAdapter, *model.Channel, *[]officialCloneNotice) {
	t.Helper()
	db := setupVoiceCatalogDB(t)
	require.NoError(t, db.AutoMigrate(&model.VoiceCloneOp{}, &model.VoiceTeam{}, &model.VoiceTeamMember{}))
	adapter := &fakeOfficialAdapter{quota: quota}
	server := httptest.NewServer(http.HandlerFunc(adapter.serve))
	t.Cleanup(server.Close)
	baseURL := server.URL
	channel := &model.Channel{Key: "adapter-key", BaseURL: &baseURL, Group: model.OfficialCloneGroup}

	var mu sync.Mutex
	notices := &[]officialCloneNotice{}
	previous := notifyOfficialCloneOwner
	notifyOfficialCloneOwner = func(userId int, notifyType string, _ string, content string) {
		mu.Lock()
		defer mu.Unlock()
		*notices = append(*notices, officialCloneNotice{userId: userId, kind: notifyType, content: content})
	}
	t.Cleanup(func() { notifyOfficialCloneOwner = previous })
	return db, adapter, channel, notices
}

func testUpload() *officialCloneUpload {
	return &officialCloneUpload{Name: "我的声音", Filename: "me.mp3", ContentType: "audio/mpeg", Visibility: model.VoiceVisibilityPrivate, Audio: []byte("ID3-audio")}
}

const testDay = int64(24 * 60 * 60)

func TestCreateOfficialCloneStowsTheLongestIdleVoice(t *testing.T) {
	db, adapter, channel, notices := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 30, SlotLimit: 30, EditsUsed: 3, EditLimit: 95})
	now := common.GetTimestamp()
	for _, voice := range []model.UserVoice{
		{UserId: 1, VoiceId: "idle-10d", UpstreamVoiceId: "idle-10d-up", VoiceName: "十天", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, CreatedAt: now - 40*testDay, LastUsedAt: now - 10*testDay},
		{UserId: 2, VoiceId: "never-used", UpstreamVoiceId: "never-used-up", VoiceName: "没用过", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, CreatedAt: now - 30*testDay},
		{UserId: 3, VoiceId: "recent", UpstreamVoiceId: "recent-up", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, CreatedAt: now - 60*testDay, LastUsedAt: now - testDay},
	} {
		require.NoError(t, db.Create(&voice).Error)
	}

	record, err := createOfficialClone(context.Background(), channel, 4, false, testUpload())
	require.NoError(t, err)

	assert.Equal(t, []string{"POST /v1/official-clones/never-used/stow"}, adapter.callsWith("POST /v1/official-clones/never-used"))
	assert.Empty(t, adapter.callsWith("POST /v1/official-clones/idle-10d"))
	stowed, err := model.GetUserVoiceByVoiceId("never-used")
	require.NoError(t, err)
	assert.Equal(t, model.VoiceStatusStowed, stowed.Status)
	assert.NotZero(t, stowed.StowedAt)
	require.Len(t, *notices, 1)
	assert.Equal(t, 2, (*notices)[0].userId)
	assert.Equal(t, kitdto.NotifyTypeVoiceCloneStowed, (*notices)[0].kind)
	assert.Contains(t, (*notices)[0].content, "没用过")
	assert.Contains(t, (*notices)[0].content, "/voice-studio")

	// The sample goes to the adapter as raw bytes with its audio type.
	require.Len(t, adapter.callsWith("POST /v1/official-clones?"), 1)
	assert.Contains(t, adapter.callsWith("POST /v1/official-clones?")[0], "filename=me.mp3")
	assert.Equal(t, []byte("ID3-audio"), adapter.createBody)
	assert.Equal(t, "audio/mpeg", adapter.createType)

	assert.Equal(t, model.VoiceEngineOfficial, record.Engine)
	assert.Equal(t, record.VoiceId, record.UpstreamVoiceId)
	ops, err := model.CountVoiceCloneOpsSince(4, model.OfficialCloneGroup, 0)
	require.NoError(t, err)
	assert.Equal(t, int64(1), ops)
}

func TestCreateOfficialClonePassesDisplayLabels(t *testing.T) {
	_, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 0, EditLimit: 95})
	upload := testUpload()
	upload.LanguageTag = "Chinese (Mandarin)"
	upload.Gender = "Male"
	upload.Accent = "mandarin"

	record, err := createOfficialClone(context.Background(), channel, 9, false, upload)
	require.NoError(t, err)

	call := adapter.callsWith("POST /v1/official-clones?")[0]
	assert.Contains(t, call, "language=Chinese+%28Mandarin%29")
	assert.Contains(t, call, "gender=Male")
	assert.Contains(t, call, "accent=mandarin")

	stored, err := model.GetUserVoiceByVoiceId(record.VoiceId)
	require.NoError(t, err)
	require.NotNil(t, stored)
	assert.Equal(t, "mandarin", stored.Accent)
}

func TestCreateOfficialCloneRefusesWhenNothingIsIdle(t *testing.T) {
	db, adapter, channel, notices := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 30, SlotLimit: 30, EditsUsed: 3, EditLimit: 95})
	now := common.GetTimestamp()
	require.NoError(t, db.Create(&model.UserVoice{UserId: 1, VoiceId: "recent", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, CreatedAt: now - 60*testDay, LastUsedAt: now - 6*testDay}).Error)

	_, err := createOfficialClone(context.Background(), channel, 4, false, testUpload())
	require.Error(t, err)
	assert.Equal(t, officialCloneSlotsFullMessage, err.Error())
	assert.Empty(t, adapter.callsWith("POST "), "nothing is stowed or created")
	assert.Empty(t, *notices)
}

func TestCreateOfficialCloneFishQuotaSkipsAccountCaps(t *testing.T) {
	_, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{
		Provider: "fish", SlotsUsed: 121, SlotLimit: -1, EditsUsed: 0, EditLimit: -1,
	})

	record, err := createOfficialClone(context.Background(), channel, 4, false, testUpload())

	require.NoError(t, err)
	assert.NotEmpty(t, record.VoiceId)
	assert.Len(t, adapter.callsWith("POST /v1/official-clones?"), 1)
}

func TestCreateOfficialCloneFishQuotaKeepsPerUserCloneLimit(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{
		Provider: "fish", SlotsUsed: 121, SlotLimit: -1, EditsUsed: 0, EditLimit: -1,
	})
	require.NoError(t, db.AutoMigrate(&model.User{}))
	require.NoError(t, db.Create(&model.User{Id: 7, Username: "fish-user", AffCode: "aff-fish", CreatedAt: model.OfficialCloneLegacyCutoff}).Error)
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "owned", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone}).Error)

	_, err := createOfficialClone(context.Background(), channel, 7, false, testUpload())

	require.Error(t, err)
	assert.Contains(t, err.Error(), "每人最多")
	assert.Empty(t, adapter.callsWith("POST "))
}

func TestCreateOfficialCloneRefusesWhenEditsAreExhausted(t *testing.T) {
	_, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 95, EditLimit: 95, ResetUnix: 1797243291})
	_, err := createOfficialClone(context.Background(), channel, 4, false, testUpload())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "本月官方克隆次数已用完")
	assert.Contains(t, err.Error(), "Sarah")
	assert.NotContains(t, err.Error(), "标准引擎")
	assert.Empty(t, adapter.callsWith("POST "))
}

func TestCreateOfficialClonePerUserLimits(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 1, EditLimit: 95})
	now := common.GetTimestamp()

	require.NoError(t, db.AutoMigrate(&model.User{}))
	require.NoError(t, db.Create(&model.User{Id: 7, Username: "new-user", AffCode: "aff-new", CreatedAt: model.OfficialCloneLegacyCutoff}).Error)
	require.NoError(t, db.Create(&model.User{Id: 10, Username: "old-user", AffCode: "aff-old", CreatedAt: model.OfficialCloneLegacyCutoff - 1}).Error)

	// 截止时间之后注册的用户：一个官方克隆就到上限了，已收起的也算；标准引擎克隆不算。
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "b", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusStowed}).Error)
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "minimax", Status: "done"}).Error)
	_, err := createOfficialClone(context.Background(), channel, 7, false, testUpload())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "每人最多 1 个官方克隆")

	// 30 天内 5 次新建/启用；更早的不算。
	for i := 0; i < model.OfficialCloneMaxOps; i++ {
		require.NoError(t, db.Create(&model.VoiceCloneOp{UserId: 8, Kind: model.VoiceCloneOpCreate, CreatedAt: now - testDay}).Error)
	}
	_, err = createOfficialClone(context.Background(), channel, 8, false, testUpload())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "30 天内最多新建或启用 5 次")

	for i := 0; i < 10; i++ {
		require.NoError(t, db.Create(&model.VoiceCloneOp{UserId: 9, Kind: model.VoiceCloneOpRestore, CreatedAt: now - 31*testDay}).Error)
	}
	assert.Empty(t, adapter.calls, "per-user limits are checked before the adapter")
	_, err = createOfficialClone(context.Background(), channel, 9, false, testUpload())
	require.NoError(t, err)

	// 截止时间之前注册的老用户仍然可以有两个。
	require.NoError(t, db.Create(&model.UserVoice{UserId: 10, VoiceId: "c", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone}).Error)
	_, err = createOfficialClone(context.Background(), channel, 10, false, testUpload())
	require.NoError(t, err)
	_, err = createOfficialClone(context.Background(), channel, 10, false, testUpload())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "每人最多 2 个官方克隆")
}

func TestRestoreOfficialClone(t *testing.T) {
	db, adapter, channel, notices := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 1, EditLimit: 95})
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "site", UpstreamVoiceId: "old-up", VoiceName: "旧音色", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusStowed, StowedAt: 100}).Error)
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "live", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone}).Error)

	record, err := restoreOfficialClone(context.Background(), channel, "site", false)
	require.NoError(t, err)
	assert.Equal(t, "旧音色", adapter.restoreName)
	assert.Equal(t, model.VoiceStatusDone, record.Status)
	stored, err := model.GetUserVoiceByVoiceId("site")
	require.NoError(t, err)
	assert.Equal(t, model.VoiceStatusDone, stored.Status)
	assert.Equal(t, "restored-upstream", stored.UpstreamVoiceId)
	assert.NotZero(t, stored.LastUsedAt)
	assert.Zero(t, stored.StowedAt)
	ops, err := model.CountVoiceCloneOpsSince(7, model.OfficialCloneGroup, 0)
	require.NoError(t, err)
	assert.Equal(t, int64(1), ops)
	require.Len(t, *notices, 1)
	assert.Equal(t, kitdto.NotifyTypeVoiceCloneRestored, (*notices)[0].kind)
	assert.Contains(t, (*notices)[0].content, "已启用，可以用了")

	_, err = restoreOfficialClone(context.Background(), channel, "live", false)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "已经启用")

	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 7, VoiceId: "package-site", VoiceName: "套餐音色", Engine: model.VoiceEngineOfficial,
		Group: model.ElevenLabsCloneGroup, Status: model.VoiceStatusStowed,
	}).Error)
	callsBefore := len(adapter.calls)
	_, err = restoreOfficialClone(context.Background(), channel, "package-site", false)
	require.Error(t, err, "a package voice must never restore through the public account route")
	assert.Len(t, adapter.calls, callsBefore, "a cross-group restore is refused before the adapter")

	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 7, VoiceId: "legacy-site", VoiceName: "旧版音色", Engine: model.VoiceEngineOfficial,
		Status: model.VoiceStatusStowed,
	}).Error)
	channel.Group = model.ElevenLabsCloneGroup
	_, err = restoreOfficialClone(context.Background(), channel, "legacy-site", false)
	require.Error(t, err, "legacy empty-group voices belong to the ordinary route")
	assert.Len(t, adapter.calls, callsBefore, "a legacy voice cannot enter the package account route")
}

func TestRestoreOfficialCloneSampleMissing(t *testing.T) {
	db, adapter, channel, notices := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 1, EditLimit: 95})
	adapter.restoreCode = http.StatusNotFound
	adapter.restoreReply = `{"error":{"message":"sample gone","code":"sample_missing"}}`
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "site", VoiceName: "x", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusStowed}).Error)

	_, err := restoreOfficialClone(context.Background(), channel, "site", false)
	require.Error(t, err)
	assert.Equal(t, officialCloneSampleMissingMessage, err.Error())
	stored, err := model.GetUserVoiceByVoiceId("site")
	require.NoError(t, err)
	assert.Equal(t, model.VoiceStatusStowed, stored.Status)
	assert.Empty(t, *notices)
}

func callVisibility(t *testing.T, userId int, voiceId string, body string) map[string]any {
	t.Helper()
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/user/voices/"+voiceId+"/visibility", strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Params = gin.Params{{Key: "id", Value: voiceId}}
	c.Set("id", userId)
	c.Set("role", common.RoleCommonUser)
	UpdateUserVoiceVisibility(c)
	var response map[string]any
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	return response
}

func TestOfficialCloneVisibilityNeedsConsent(t *testing.T) {
	db := setupVoiceCatalogDB(t)
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "official", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, Visibility: model.VoiceVisibilityPrivate}).Error)
	require.NoError(t, db.Create(&model.UserVoice{UserId: 7, VoiceId: "minimax", Status: "done", Visibility: model.VoiceVisibilityPrivate}).Error)

	response := callVisibility(t, 7, "official", `{"visibility":"public"}`)
	assert.Equal(t, false, response["success"])
	assert.Equal(t, officialCloneConsentMessage, response["message"])
	stored, _ := model.GetUserVoiceByVoiceId("official")
	assert.Equal(t, model.VoiceVisibilityPrivate, stored.Visibility)

	response = callVisibility(t, 7, "official", `{"visibility":"public","consent":true}`)
	assert.Equal(t, true, response["success"])

	// 标准引擎（MiniMax）的行为不变：不要求 consent。
	response = callVisibility(t, 7, "minimax", `{"visibility":"public"}`)
	assert.Equal(t, true, response["success"])
}

func TestOfficialCloneUploadConsentAndName(t *testing.T) {
	build := func(fields map[string]string) *gin.Context {
		var buf bytes.Buffer
		writer := multipart.NewWriter(&buf)
		for key, value := range fields {
			require.NoError(t, writer.WriteField(key, value))
		}
		header := textproto.MIMEHeader{}
		header.Set("Content-Disposition", `form-data; name="file"; filename="clip.wav"`)
		header.Set("Content-Type", "application/octet-stream")
		part, err := writer.CreatePart(header)
		require.NoError(t, err)
		_, _ = part.Write([]byte("RIFF"))
		require.NoError(t, writer.Close())
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(http.MethodPost, "/api/user/voices/official", &buf)
		c.Request.Header.Set("Content-Type", writer.FormDataContentType())
		return c
	}

	_, err := readOfficialCloneUpload(build(map[string]string{"name": "公开", "visibility": "public"}))
	require.Error(t, err)
	assert.Equal(t, officialCloneConsentMessage, err.Error())

	_, err = readOfficialCloneUpload(build(map[string]string{"name": strings.Repeat("名", 41)}))
	require.Error(t, err)

	upload, err := readOfficialCloneUpload(build(map[string]string{"name": "公开", "visibility": "public", "consent": "true"}))
	require.NoError(t, err)
	assert.Equal(t, model.VoiceVisibilityPublic, upload.Visibility)
	assert.Equal(t, "clip.wav", upload.Filename)
	assert.Equal(t, "audio/wav", upload.ContentType, "the extension refines a generic browser type")

	upload, err = readOfficialCloneUpload(build(map[string]string{"name": "默认"}))
	require.NoError(t, err)
	assert.Equal(t, model.VoiceVisibilityPrivate, upload.Visibility)
}

func TestOfficialCloneRawUpload(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/api/user/voices/official?name=WZ&visibility=private&language_tag=Chinese&gender=Male&filename=wz-ele_v4.mp3", strings.NewReader("RIFF-sample"))
	c.Request.Header.Set("Content-Type", "audio/wav")

	upload, err := readOfficialCloneUpload(c)
	require.NoError(t, err)
	assert.Equal(t, "WZ", upload.Name)
	assert.Equal(t, "wz-ele_v4.mp3", upload.Filename)
	assert.Equal(t, "audio/wav", upload.ContentType)
	assert.Equal(t, "Chinese", upload.LanguageTag)
	assert.Equal(t, "Male", upload.Gender)
	assert.Equal(t, model.VoiceVisibilityPrivate, upload.Visibility)
	assert.Equal(t, []byte("RIFF-sample"), upload.Audio)
}

func TestOfficialCloneRawUploadNeedsPublicConsent(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/api/user/voices/official?name=WZ&visibility=public&filename=clip.wav", strings.NewReader("RIFF-sample"))
	c.Request.Header.Set("Content-Type", "audio/wav")

	_, err := readOfficialCloneUpload(c)
	require.EqualError(t, err, officialCloneConsentMessage)
}

func TestOfficialCloneRawUploadRejectsOversizeAndEmptySamples(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want string
	}{
		{name: "empty", body: "", want: "录音文件是空的，请重新选择一段录音"},
		{name: "oversize", body: strings.Repeat("a", maxVoiceUploadBytes+1), want: "录音文件超过了大小限制，请换一个 20 MB 以内的录音再上传"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/api/user/voices/official?name=WZ&filename=clip.wav", strings.NewReader(tc.body))
			c.Request.Header.Set("Content-Type", "audio/wav")

			_, err := readOfficialCloneUpload(c)
			require.EqualError(t, err, tc.want)
		})
	}
}

func TestOfficialCloneMalformedMultipartDoesNotReportSizeLimit(t *testing.T) {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodPost, "/api/user/voices/official", strings.NewReader("incomplete"))
	c.Request.Header.Set("Content-Type", "multipart/form-data")

	_, err := readOfficialCloneUpload(c)
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "20 MB")
}

func TestOfficialClonesInCatalogNeverExposeUpstreamIds(t *testing.T) {
	db := setupVoiceCatalogDB(t)
	for _, voice := range []model.UserVoice{
		{UserId: 7, VoiceId: "mine", UpstreamVoiceId: "mine-up-secret", VoiceName: "我的", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, Visibility: model.VoiceVisibilityPrivate},
		{UserId: 8, VoiceId: "theirs-private", UpstreamVoiceId: "theirs-up-secret", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, Visibility: model.VoiceVisibilityPrivate},
		{UserId: 8, VoiceId: "theirs-public", UpstreamVoiceId: "public-up-secret", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusStowed, Visibility: model.VoiceVisibilityPublic},
	} {
		require.NoError(t, db.Create(&voice).Error)
	}
	// An older adapter may still list the account's clones by upstream id.
	catalog := voiceCatalogPayload{Voices: []voiceCatalogItem{
		{VoiceId: "Sarah", Source: "premade"},
		{VoiceId: "mine-up-secret", Source: "cloned"},
		{VoiceId: "theirs-up-secret", Source: "cloned"},
	}}
	result := appendOfficialClones(filterVisibleVoices(catalog, 7, false), 7, false, model.OfficialCloneGroup)

	payload, err := common.Marshal(result)
	require.NoError(t, err)
	assert.NotContains(t, string(payload), "up-secret")
	ids := []string{}
	for _, item := range result.Voices {
		ids = append(ids, item.VoiceId)
	}
	assert.ElementsMatch(t, []string{"Sarah", "mine", "theirs-public"}, ids)
	for _, item := range result.Voices {
		if item.VoiceId == "theirs-public" {
			assert.Equal(t, "official", item.Engine)
			assert.True(t, item.Official)
			assert.Equal(t, "cloned", item.Source)
			assert.Equal(t, model.VoiceStatusStowed, item.Status)
			assert.False(t, item.CanDelete)
		}
	}

	admin := appendOfficialClones(voiceCatalogPayload{}, 1, true, model.OfficialCloneGroup)
	assert.Len(t, admin.Voices, 3)

	view, err := common.Marshal(officialCloneView(&model.UserVoice{VoiceId: "mine", UpstreamVoiceId: "mine-up-secret"}))
	require.NoError(t, err)
	assert.NotContains(t, string(view), "up-secret")
	assert.Contains(t, string(view), `"engine":"official"`)
}

func TestPromoteCloneForOfficialMovesOnceAndReuses(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 3, SlotLimit: 30, EditsUsed: 3, EditLimit: 95})
	require.NoError(t, db.AutoMigrate(&model.Channel{}))
	previousCache := common.MemoryCacheEnabled
	common.MemoryCacheEnabled = false
	t.Cleanup(func() { common.MemoryCacheEnabled = previousCache })
	channel.Id = 72
	channel.Status = common.ChannelStatusEnabled
	require.NoError(t, db.Create(channel).Error)
	source := &model.UserVoice{UserId: 87, VoiceId: "standard-krueger", VoiceName: "Krueger", Status: "done"}
	require.NoError(t, db.Create(source).Error)

	// A client that times out mid-move retries at once; both requests must end
	// on the same official copy and spend one monthly create, not two.
	var wg sync.WaitGroup
	results := make([]*model.UserVoice, 2)
	errs := make([]error, 2)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = promoteCloneForOfficial(context.Background(), 72, source, false)
		}(i)
	}
	wg.Wait()
	require.NoError(t, errs[0])
	require.NoError(t, errs[1])
	assert.Equal(t, results[0].VoiceId, results[1].VoiceId)
	assert.Len(t, adapter.callsWith("POST /v1/official-clones?"), 1)
	assert.Equal(t, "vibi", adapter.speechRoute, "the sample must come from the third-party route")
	assert.Equal(t, "standard-krueger", adapter.speechVoice)

	created, err := model.GetUserVoiceByVoiceId(results[0].VoiceId)
	require.NoError(t, err)
	assert.Equal(t, model.VoiceEngineOfficial, created.Engine)
	assert.Equal(t, "standard-krueger", created.PromotedFrom)
	assert.Equal(t, "Krueger", created.VoiceName)
	assert.Equal(t, model.VoiceVisibilityPrivate, created.Visibility)
}

func TestPromoteCloneForOfficialReusesAnEarlierManualMove(t *testing.T) {
	db, adapter, _, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 3, SlotLimit: 30, EditsUsed: 3, EditLimit: 95})
	source := &model.UserVoice{UserId: 87, VoiceId: "standard-old", VoiceName: "Old", Status: "done"}
	require.NoError(t, db.Create(source).Error)
	// Moved before promoted_from existed: only the owner and name link them.
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 87, VoiceId: "official-old", VoiceName: "Old", Status: model.VoiceStatusDone,
		Engine: model.VoiceEngineOfficial, UpstreamVoiceId: "official-old",
	}).Error)

	record, err := promoteCloneForOfficial(context.Background(), 72, source, false)
	require.NoError(t, err)
	assert.Equal(t, "official-old", record.VoiceId)
	assert.Empty(t, adapter.callsWith(""), "reusing must not touch the adapter")
}

func TestAdminOfficialCloneOverviewShowsHoldersAndNearStow(t *testing.T) {
	db, _, _, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 5, SlotLimit: 30, EditsUsed: 10, EditLimit: 95})
	now := common.GetTimestamp()
	for _, voice := range []model.UserVoice{
		// Idle for six days: it will be put away within the next day.
		{UserId: 7, VoiceId: "near", VoiceName: "快收起", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, CreatedAt: now - 10*testDay, LastUsedAt: now - 6*testDay - 3600},
		{UserId: 7, VoiceId: "stowed", VoiceName: "已收起", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusStowed, CreatedAt: now - 10*testDay, LastUsedAt: now - 9*testDay, StowedAt: now - testDay},
		{UserId: 8, VoiceId: "fresh", VoiceName: "在用", Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, CreatedAt: now - 10*testDay, LastUsedAt: now - 600},
		// A standard clone is not part of the official account's budget.
		{UserId: 8, VoiceId: "standard", VoiceName: "标准", Status: model.VoiceStatusDone, CreatedAt: now},
	} {
		require.NoError(t, db.Create(&voice).Error)
	}

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	GetAdminOfficialCloneOverview(c)

	var response struct {
		Success bool `json:"success"`
		Data    struct {
			Totals map[string]int `json:"totals"`
			Limits map[string]int `json:"limits"`
			Users  []struct {
				UserId int `json:"user_id"`
				Total  int `json:"total"`
				Active int `json:"active"`
				Stowed int `json:"stowed"`
				Limit  int `json:"limit"`
			} `json:"users"`
			NearStow []struct {
				VoiceId string `json:"voice_id"`
				StowAt  int64  `json:"stow_at"`
			} `json:"near_stow"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.True(t, response.Success)

	assert.Equal(t, 3, response.Data.Totals["all"])
	assert.Equal(t, 2, response.Data.Totals["active"])
	assert.Equal(t, 1, response.Data.Totals["stowed"])
	assert.Equal(t, 2, response.Data.Totals["owners"])
	assert.Equal(t, model.OfficialCloneMaxPerUser, response.Data.Limits["per_user"])
	assert.Equal(t, model.OfficialCloneMaxPerLegacyUser, response.Data.Limits["per_user_legacy"])
	assert.Equal(t, int(model.OfficialCloneLegacyCutoff), response.Data.Limits["legacy_cutoff"])

	// The busiest owner comes first, and the stowed clone still counts.
	require.Len(t, response.Data.Users, 2)
	assert.Equal(t, 7, response.Data.Users[0].UserId)
	assert.Equal(t, 2, response.Data.Users[0].Total)
	assert.Equal(t, 1, response.Data.Users[0].Active)
	assert.Equal(t, 1, response.Data.Users[0].Stowed)
	assert.Equal(t, 1, response.Data.Users[1].Total)

	require.Len(t, response.Data.NearStow, 1)
	assert.Equal(t, "near", response.Data.NearStow[0].VoiceId)
	assert.Equal(t, now-6*testDay-3600+model.OfficialCloneIdleForStow, response.Data.NearStow[0].StowAt)
}

func TestVoicePackagePlanStaysOutOfTheSubscriptionStore(t *testing.T) {
	confirmPaymentComplianceForTest(t)
	db := setupIsolatedVoiceDatabase(t)
	require.NoError(t, db.AutoMigrate(&model.User{}, &model.SubscriptionPlan{}, &model.UserSubscription{}))
	user := &model.User{Username: "buyer", Password: "password123", Quota: 100_000_000, Status: common.UserStatusEnabled}
	require.NoError(t, db.Create(user).Error)
	store := &model.SubscriptionPlan{Title: "Monthly", PriceAmount: 10, DurationUnit: "month", DurationValue: 1, Enabled: true, TotalAmount: 1000}
	voicePackage := &model.SubscriptionPlan{Title: "Voice package", PriceAmount: 69, DurationUnit: "month", DurationValue: 1, Enabled: true, TotalAmount: 9_000_000}
	require.NoError(t, db.Create(store).Error)
	require.NoError(t, db.Create(voicePackage).Error)
	setting := operation_setting.GetVoicePackageSetting()
	previousPlanId := setting.PlanId
	setting.PlanId = voicePackage.Id
	t.Cleanup(func() { setting.PlanId = previousPlanId })

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/subscription/plans", nil)
	GetSubscriptionPlans(c)
	var listing struct {
		Data []SubscriptionPlanDTO `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &listing))
	require.Len(t, listing.Data, 1)
	assert.Equal(t, store.Id, listing.Data[0].Plan.Id)

	recorder = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/subscription/balance/pay", strings.NewReader(`{"plan_id":`+strconv.Itoa(voicePackage.Id)+`}`))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("id", user.Id)
	SubscriptionRequestBalancePay(c)
	var payment map[string]any
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &payment))
	assert.Equal(t, false, payment["success"])
	var subscriptions int64
	require.NoError(t, db.Model(&model.UserSubscription{}).Where("user_id = ?", user.Id).Count(&subscriptions).Error)
	assert.Zero(t, subscriptions)
}

func TestNormalizeDesignDescriptionPadsShortChinesePrompts(t *testing.T) {
	_, err := normalizeDesignDescription("太短")
	require.Error(t, err)

	got, err := normalizeDesignDescription("低沉温柔的深夜电台男声")
	require.NoError(t, err)
	assert.Contains(t, got, "低沉温柔的深夜电台男声")
	assert.Contains(t, got, designDescriptionPad)
	assert.GreaterOrEqual(t, len([]rune(got)), 20)

	_, err = normalizeDesignDescription(strings.Repeat("声", 1001))
	require.Error(t, err)
}

func TestCreateDesignVoiceRecordsOwnershipAndSource(t *testing.T) {
	_, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 3, SlotLimit: 30, EditsUsed: 3, EditLimit: 95})
	record, err := createDesignVoice(
		context.Background(), channel, 41, false,
		"电台男声", "低沉温柔的深夜电台男声"+designDescriptionPad, "generated-preview-1",
		"zh", "", "", "", "",
	)
	require.NoError(t, err)
	assert.Equal(t, "designed-voice", record.VoiceId)
	assert.Equal(t, model.VoiceEngineOfficial, record.Engine)
	assert.Equal(t, model.VoiceSourceDesign, record.Source)
	assert.Equal(t, model.VoiceVisibilityPrivate, record.Visibility)
	assert.Equal(t, "zh", record.LanguageTag)
	assert.Equal(t, []string{"POST /v1/text-to-voice"}, adapter.callsWith("POST /v1/text-to-voice"))

	stored, err := model.GetUserVoiceByVoiceId("designed-voice")
	require.NoError(t, err)
	require.NotNil(t, stored)
	assert.Equal(t, model.VoiceSourceDesign, stored.Source)

	ops, err := model.CountVoiceCloneOpsSince(41, model.OfficialCloneGroup, 0)
	require.NoError(t, err)
	assert.Equal(t, int64(1), ops)
}

func TestCreateDesignVoiceRespectsThePerUserLimit(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 1, EditLimit: 95})
	now := common.GetTimestamp()
	for i := 0; i < model.OfficialCloneMaxPerUser; i++ {
		require.NoError(t, db.Create(&model.UserVoice{
			UserId: 42, VoiceId: "mine-" + string(rune('a'+i)),
			Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusDone, CreatedAt: now,
		}).Error)
	}
	_, err := createDesignVoice(context.Background(), channel, 42, false, "再来一个", "低沉温柔的深夜电台男声"+designDescriptionPad, "generated-preview-2", "", "", "", "", "")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "每人最多")
	assert.Empty(t, adapter.callsWith("POST /v1/text-to-voice"))
}

func TestDesignVoicesAreNeverAutoStowed(t *testing.T) {
	db, _, _, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 30, SlotLimit: 30, EditsUsed: 1, EditLimit: 95})
	now := common.GetTimestamp()
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 1, VoiceId: "design-idle", Engine: model.VoiceEngineOfficial,
		Source: model.VoiceSourceDesign, Status: model.VoiceStatusDone,
		CreatedAt: now - 30*testDay, LastUsedAt: now - 20*testDay,
	}).Error)
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 2, VoiceId: "sample-idle", Engine: model.VoiceEngineOfficial,
		Source: model.VoiceSourceSample, Status: model.VoiceStatusDone,
		CreatedAt: now - 30*testDay, LastUsedAt: now - 20*testDay,
	}).Error)

	voices, err := model.PickStowableOfficialClones(now-model.OfficialCloneIdleForStow, 10)
	require.NoError(t, err)
	require.Len(t, voices, 1)
	assert.Equal(t, "sample-idle", voices[0].VoiceId)
}

func TestStowingOrRestoringADesignVoiceIsRefused(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 30, SlotLimit: 30, EditsUsed: 5, EditLimit: 95})
	now := common.GetTimestamp()
	record := &model.UserVoice{
		UserId: 3, VoiceId: "design-1", VoiceName: "电台",
		Engine: model.VoiceEngineOfficial, Source: model.VoiceSourceDesign,
		Status: model.VoiceStatusDone, UpstreamVoiceId: "design-1", CreatedAt: now,
	}
	require.NoError(t, db.Create(record).Error)

	err := stowOfficialCloneForUser(context.Background(), channel, record, now)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "没有录音样本")

	require.NoError(t, db.Model(record).Update("status", model.VoiceStatusStowed).Error)
	_, err = restoreOfficialClone(context.Background(), channel, "design-1", false)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "没有录音样本")
	assert.Empty(t, adapter.callsWith("POST /v1/official-clones/"), "a refused action must not touch the adapter")
}

func TestDesignPreviewBudgetCountsPerDayAndKind(t *testing.T) {
	db, _, _, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	now := common.GetTimestamp()
	for i := 0; i < designPreviewDailyLimit; i++ {
		require.NoError(t, model.RecordVoiceCloneOp(5, "", model.VoiceCloneOpDesignPreview, model.OfficialCloneGroup, now-int64(i)))
	}
	// Its own kind only, and only inside the rolling day.
	require.NoError(t, model.RecordVoiceCloneOp(5, "", model.VoiceCloneOpCreate, model.OfficialCloneGroup, now))
	require.NoError(t, model.RecordVoiceCloneOp(5, "", model.VoiceCloneOpDesignPreview, model.OfficialCloneGroup, now-25*60*60))
	require.NoError(t, model.RecordVoiceCloneOp(6, "", model.VoiceCloneOpDesignPreview, model.OfficialCloneGroup, now))

	used, err := model.CountVoiceCloneOpsSinceKind(5, model.VoiceCloneOpDesignPreview, now-24*60*60)
	require.NoError(t, err)
	assert.Equal(t, int64(designPreviewDailyLimit), used)
	assert.NotNil(t, db)
}

func TestRemixOfficialVoiceChecksOwnershipAndUsesTheSourceVoice(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 1, EditLimit: 95})
	now := common.GetTimestamp()
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 9, VoiceId: "mine", VoiceName: "我的音色",
		Engine: model.VoiceEngineOfficial, Source: model.VoiceSourceSample,
		Status: model.VoiceStatusDone, UpstreamVoiceId: "up-1", CreatedAt: now,
	}).Error)
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 9, VoiceId: "standard", VoiceName: "标准",
		Status: model.VoiceStatusDone, CreatedAt: now,
	}).Error)

	previews, err := remixOfficialVoice(
		context.Background(), channel, 9, false, "mine",
		"更年轻更温柔，语速慢一些，适合睡前电台",
		designExtras{},
	)
	require.NoError(t, err)
	require.Len(t, previews, 1)
	assert.Equal(t, []string{"POST /v1/text-to-voice/remix"}, adapter.callsWith("POST /v1/text-to-voice/remix"))

	// Another user's voice is refused before the account is touched.
	_, err = remixOfficialVoice(
		context.Background(), channel, 10, false, "mine",
		"更年轻更温柔，语速慢一些，适合睡前电台",
		designExtras{},
	)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "只能改造你自己创建的音色")

	// Standard-engine clones live on another account and are not remixable.
	_, err = remixOfficialVoice(
		context.Background(), channel, 9, false, "standard",
		"更年轻更温柔，语速慢一些，适合睡前电台",
		designExtras{},
	)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "只能改造你自己在官方账号上的音色")
	assert.Len(t, adapter.callsWith("POST /v1/text-to-voice/remix"), 1)
}

func TestRemixRefusesStowedVoices(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	require.NoError(t, db.Create(&model.UserVoice{
		UserId: 9, VoiceId: "stowed", VoiceName: "收起的",
		Engine: model.VoiceEngineOfficial, Status: model.VoiceStatusStowed,
	}).Error)
	_, err := remixOfficialVoice(
		context.Background(), channel, 9, false, "stowed",
		"更年轻更温柔，语速慢一些，适合睡前电台",
		designExtras{},
	)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "先点「启用」再改造")
	assert.Empty(t, adapter.callsWith("POST /v1/text-to-voice/remix"))
}

func TestDesignModelDefaultsToV3AndRejectsUnknowns(t *testing.T) {
	model, err := designModel("")
	require.NoError(t, err)
	assert.Equal(t, designModelV3, model)

	model, err = designModel("  eleven_multilingual_ttv_v2  ")
	require.NoError(t, err)
	assert.Equal(t, designModelV2, model)

	model, err = designModel("voice-design-1")
	require.NoError(t, err)
	assert.Equal(t, designModelFish, model)

	_, err = designModel("eleven_ttv_v4")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "不支持这个生成模型")
}

func TestDesignReferenceAudioIsOnlyAcceptedOnV3(t *testing.T) {
	clip := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("ID3"), 64))

	audio, err := designReferenceAudio(clip, designModelV3)
	require.NoError(t, err)
	assert.Equal(t, clip, audio)

	// A data URL from the browser's FileReader is accepted with its prefix cut.
	audio, err = designReferenceAudio("data:audio/mpeg;base64,"+clip, designModelV3)
	require.NoError(t, err)
	assert.Equal(t, clip, audio)

	_, err = designReferenceAudio(clip, designModelV2)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "只能配合 v3 模型")

	_, err = designReferenceAudio("not base64!!", designModelV3)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "读取失败")

	// An empty clip is not an error: it just means the caller did not upload one.
	audio, err = designReferenceAudio("   ", designModelV2)
	require.NoError(t, err)
	assert.Empty(t, audio)
}

func TestDesignReferenceAudioRejectsOversizedClips(t *testing.T) {
	// One byte over the decoded limit, base64-encoded.
	oversized := base64.StdEncoding.EncodeToString(make([]byte, designReferenceMaxBytes+1))
	_, err := designReferenceAudio(oversized, designModelV3)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "参考音频太大了")
}

func TestDesignPayloadForwardsOnlyChosenKnobs(t *testing.T) {
	guidance := 7.5
	loudness := -0.25
	strength := 0.75
	enhance := true
	payload := designPayload(
		"低沉温柔的深夜电台男声",
		designModelV3,
		designPreviewBody{GuidanceScale: &guidance, Loudness: &loudness, ShouldEnhance: &enhance},
		"QUJD",
		&strength,
	)
	assert.Equal(t, designModelV3, payload["model_id"])
	assert.Equal(t, "QUJD", payload["reference_audio_base64"])
	assert.Equal(t, 0.75, payload["prompt_strength"])
	assert.Equal(t, 7.5, payload["guidance_scale"])
	assert.Equal(t, -0.25, payload["loudness"])
	assert.Equal(t, true, payload["should_enhance"])
	// Unset knobs stay out so the provider keeps its own defaults.
	_, hasSeed := payload["seed"]
	_, hasQuality := payload["quality"]
	assert.False(t, hasSeed)
	assert.False(t, hasQuality)

	bare := designPayload("描述够长可以直接用", designModelV3, designPreviewBody{}, "", nil)
	assert.Equal(t, map[string]any{
		"voice_description": "描述够长可以直接用",
		"model_id":          designModelV3,
	}, bare)
}

func TestFishDesignPayloadForwardsPromptOptions(t *testing.T) {
	n := 2
	speed := 1.1
	steps := 24
	instruction := 2.5
	payload := designPayload(
		"温柔的中文男声",
		designModelFish,
		designPreviewBody{
			ReferenceText:         "你好，这是我的新音色。",
			Language:              "zh",
			N:                     &n,
			Speed:                 &speed,
			NumStep:               &steps,
			InstructGuidanceScale: &instruction,
		},
		"",
		nil,
	)
	assert.Equal(t, designModelFish, payload["model_id"])
	assert.Equal(t, "你好，这是我的新音色。", payload["reference_text"])
	assert.Equal(t, "zh", payload["language"])
	assert.Equal(t, 2, payload["n"])
	assert.Equal(t, 1.1, payload["speed"])
	assert.Equal(t, 24, payload["num_step"])
	assert.Equal(t, 2.5, payload["instruct_guidance_scale"])
}

func TestFishDesignValidationRejectsElevenLabsOptions(t *testing.T) {
	quality := 0.7
	err := validateFishDesignBody(designPreviewBody{Quality: &quality})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "ElevenLabs")

	n := 5
	err = validateFishDesignBody(designPreviewBody{N: &n})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "1 到 4")
}

func TestCreateDesignVoiceForwardsFishCandidateAudio(t *testing.T) {
	_, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{SlotsUsed: 1, SlotLimit: 30, EditsUsed: 1, EditLimit: 95})
	audio := base64.StdEncoding.EncodeToString([]byte("RIFF-designed"))
	record, err := createDesignVoice(
		context.Background(), channel, 41, false,
		"设计音色", "温柔的中文男声", "fish-candidate-1", "zh", audio, "你好，这是我的新音色。", "v1:signature", "f12345678",
	)
	require.NoError(t, err)
	assert.Equal(t, "designed-voice", record.VoiceId)
	var payload map[string]string
	require.NoError(t, common.Unmarshal(adapter.designCreateBody, &payload))
	assert.Equal(t, audio, payload["audio_base64"])
	assert.Equal(t, "你好，这是我的新音色。", payload["reference_text"])
	assert.Equal(t, "zh", payload["language"])
	assert.Equal(t, "v1:signature", payload["design_signature"])
	assert.Equal(t, "f12345678", payload["design_account_id"])
}

func TestVoiceAdapterResponseLimitFitsDesignPreviews(t *testing.T) {
	// Measured on the live account: three previews are 1.85 MB at 128 kbps.
	assert.GreaterOrEqual(t, voiceAdapterResponseLimit("/v1/text-to-voice/design"), int64(2<<20))
	assert.GreaterOrEqual(t, voiceAdapterResponseLimit("/v1/text-to-voice/remix?output_format=mp3_44100_64"), int64(2<<20))
	// Everything else keeps the tight cap.
	assert.Equal(t, int64(1<<20), voiceAdapterResponseLimit("/v1/official-clones/quota"))
}

func TestVoiceAdapterRequestReadsLargeDesignPreviews(t *testing.T) {
	// A 1.5 MB body is exactly the shape that used to be silently truncated at
	// 1 MiB, leaving the handler with unparsable JSON.
	big := `{"previews":[{"generated_voice_id":"v1","audio_base_64":"` + strings.Repeat("QUJD", 380_000) + `"}]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(big))
	}))
	t.Cleanup(server.Close)
	baseURL := server.URL
	channel := &model.Channel{Key: "adapter-key", BaseURL: &baseURL, Group: model.OfficialCloneGroup}
	previous := voiceProxyClient
	voiceProxyClient = server.Client()
	t.Cleanup(func() { voiceProxyClient = previous })

	status, payload, err := voiceAdapterRequest(context.Background(), channel, http.MethodPost, "/v1/text-to-voice/design", []byte(`{}`), "application/json")
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, status)
	assert.Equal(t, len(big), len(payload), "the whole body must reach the handler")
}

// registerVoiceToolChannel stores the fixture channel and the ability that
// routes eleven-v4 to it, the same lookup voiceToolChannel performs for the
// API handler.
func registerVoiceToolChannel(t *testing.T, db *gorm.DB, channel *model.Channel) {
	t.Helper()
	channel.Name = "voice-account-test"
	channel.Group = "default"
	channel.Status = common.ChannelStatusEnabled
	require.NoError(t, db.AutoMigrate(&model.Channel{}, &model.Ability{}))
	require.NoError(t, db.Create(channel).Error)
	require.NoError(t, db.Create(&model.Ability{
		Group: "default", Model: "eleven-v4", ChannelId: channel.Id, Enabled: true,
	}).Error)
}

func callVoiceAccountHealth(t *testing.T, db *gorm.DB, channel *model.Channel) *httptest.ResponseRecorder {
	t.Helper()
	registerVoiceToolChannel(t, db, channel)
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/user/voice-tools/account", nil)
	c.Set("group", "default")
	GetVoiceAccountHealth(c)
	return recorder
}

func TestGetVoiceAccountHealthPassesThroughTheAdapter(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	adapter.accountReply = `{"checked_at":1764000000,` +
		`"health":{"ok":true,"detail":""},` +
		`"pool":{"total":2,"available":2,"resting":0},"reserve":2000,` +
		`"accounts":[` +
		`{"key_id":"ab12cd34","available":true,"resting":false,"error":"","used":123456,"limit":500000,"remaining":376544,"reset_unix":1797243291},` +
		`{"key_id":"cd34ef56","available":false,"resting":false,"error":"status 401","used":null,"limit":null,"remaining":null,"reset_unix":null}]}`

	recorder := callVoiceAccountHealth(t, db, channel)

	var response struct {
		Success bool `json:"success"`
		Data    struct {
			CheckedAt int64 `json:"checked_at"`
			Health    struct {
				Ok     bool   `json:"ok"`
				Detail string `json:"detail"`
			} `json:"health"`
			Pool struct {
				Total     int `json:"total"`
				Available int `json:"available"`
				Resting   int `json:"resting"`
			} `json:"pool"`
			Reserve  int `json:"reserve"`
			Accounts []struct {
				KeyId     string `json:"key_id"`
				Available bool   `json:"available"`
				Resting   bool   `json:"resting"`
				Error     string `json:"error"`
				Used      int64  `json:"used"`
				Limit     int64  `json:"limit"`
				Remaining int64  `json:"remaining"`
				ResetUnix int64  `json:"reset_unix"`
			} `json:"accounts"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.True(t, response.Success)
	assert.Equal(t, []string{"GET /v1/official-account"}, adapter.callsWith("GET /v1/official-account"))

	assert.Equal(t, int64(1764000000), response.Data.CheckedAt)
	assert.True(t, response.Data.Health.Ok)
	assert.Equal(t, 2, response.Data.Pool.Total)
	assert.Equal(t, 2, response.Data.Pool.Available)
	assert.Zero(t, response.Data.Pool.Resting)
	assert.Equal(t, 2000, response.Data.Reserve)

	require.Len(t, response.Data.Accounts, 2)
	first := response.Data.Accounts[0]
	assert.Equal(t, "ab12cd34", first.KeyId)
	assert.True(t, first.Available)
	assert.False(t, first.Resting)
	assert.Empty(t, first.Error)
	assert.Equal(t, int64(123456), first.Used)
	assert.Equal(t, int64(500000), first.Limit)
	assert.Equal(t, int64(376544), first.Remaining)
	assert.Equal(t, int64(1797243291), first.ResetUnix)

	second := response.Data.Accounts[1]
	assert.Equal(t, "cd34ef56", second.KeyId)
	assert.False(t, second.Available)
	assert.Equal(t, "status 401", second.Error)
	assert.Zero(t, second.Used, "an unreadable key reports no numbers")
	assert.Zero(t, second.Limit)
	assert.Zero(t, second.Remaining)
}

func TestGetVoiceAccountHealthReportsAdapterFailures(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	adapter.accountCode = http.StatusBadGateway
	adapter.accountReply = `{"error":{"message":"upstream unavailable"}}`

	recorder := callVoiceAccountHealth(t, db, channel)

	var response struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.False(t, response.Success)
	assert.Contains(t, response.Message, "语音服务暂时出错")
	assert.Equal(t, []string{"GET /v1/official-account"}, adapter.callsWith("GET /v1/official-account"))
}

// callVoiceToolEndpoint invokes one admin voice-tool handler against the
// fixture channel, the way the router does with the JSON envelope.
func callVoiceToolEndpoint(t *testing.T, db *gorm.DB, channel *model.Channel, method, target, body string, params gin.Params, handler gin.HandlerFunc) *httptest.ResponseRecorder {
	t.Helper()
	registerVoiceToolChannel(t, db, channel)
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
		c.Request = httptest.NewRequest(method, target, reader)
		c.Request.Header.Set("Content-Type", "application/json")
	} else {
		c.Request = httptest.NewRequest(method, target, nil)
	}
	c.Params = params
	c.Set("group", "default")
	handler(c)
	return recorder
}

func TestGetOfficialVoiceMirrorsPassesThroughTheAdapter(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	adapter.mirrorReply = `{"accounts":[{"key_id":"ab12cd34","remaining":99123}],` +
		`"voices":[{"voice_id":"site-1","name":"Site","category":"cloned",` +
		`"holder":"ab12cd34","mirrorable":true,"mirrored":[]}]}`

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodGet,
		"/api/user/voice-tools/official-voices/mirrors", "", nil, GetOfficialVoiceMirrors)

	var response struct {
		Success bool `json:"success"`
		Data    struct {
			Accounts []struct {
				KeyId     string `json:"key_id"`
				Remaining int64  `json:"remaining"`
			} `json:"accounts"`
			Voices []struct {
				VoiceId    string   `json:"voice_id"`
				Holder     string   `json:"holder"`
				Mirrorable bool     `json:"mirrorable"`
				Mirrored   []string `json:"mirrored"`
			} `json:"voices"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.True(t, response.Success)
	assert.Equal(t, []string{"GET /v1/official-voices/mirrors"}, adapter.callsWith("GET /v1/official-voices/mirrors"))
	require.Len(t, response.Data.Accounts, 1)
	assert.Equal(t, int64(99123), response.Data.Accounts[0].Remaining)
	require.Len(t, response.Data.Voices, 1)
	assert.Equal(t, "site-1", response.Data.Voices[0].VoiceId)
	assert.True(t, response.Data.Voices[0].Mirrorable)
	assert.Empty(t, response.Data.Voices[0].Mirrored)
}

func TestCreateOfficialVoiceMirrorForwardsTheVoiceId(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodPost,
		"/api/user/voice-tools/official-voices/mirrors", `{"voice_id":"site-1"}`, nil,
		CreateOfficialVoiceMirror)

	var response struct {
		Success bool `json:"success"`
		Data    struct {
			MirrorVoiceId string `json:"mirror_voice_id"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.True(t, response.Success)
	assert.Equal(t, "copy-b1", response.Data.MirrorVoiceId)
	assert.Equal(t, []string{"POST /v1/official-voices/mirrors"}, adapter.callsWith("POST /v1/official-voices/mirrors"))
	assert.JSONEq(t, `{"voice_id":"site-1"}`, string(adapter.mirrorBody))
}

func TestRemoveOfficialVoiceMirrorForwardsTheVoiceId(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	adapter.mirrorReply = `{"voice_id":"site-1","removed":["ab12cd34"]}`

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodDelete,
		"/api/user/voice-tools/official-voices/mirrors/site-1", "",
		gin.Params{{Key: "voiceId", Value: "site-1"}}, RemoveOfficialVoiceMirror)

	var response struct {
		Success bool `json:"success"`
		Data    struct {
			Removed []string `json:"removed"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.True(t, response.Success)
	assert.Equal(t, []string{"ab12cd34"}, response.Data.Removed)
	assert.Equal(t, []string{"POST /v1/official-voices/mirrors/remove"}, adapter.callsWith("POST /v1/official-voices/mirrors/remove"))
	assert.JSONEq(t, `{"voice_id":"site-1"}`, string(adapter.mirrorBody))
}

func TestOfficialVoiceMirrorRefusesABadVoiceId(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodPost,
		"/api/user/voice-tools/official-voices/mirrors", `{"voice_id":"../etc"}`, nil,
		CreateOfficialVoiceMirror)

	var response struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.False(t, response.Success)
	assert.Contains(t, response.Message, "音色 ID")
	assert.Empty(t, adapter.callsWith("POST /v1/official-voices/mirrors"))
}

func TestRemoveOfficialVoiceMirrorRefusesABadVoiceId(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodDelete,
		"/api/user/voice-tools/official-voices/mirrors/../etc", "",
		gin.Params{{Key: "voiceId", Value: "../etc"}}, RemoveOfficialVoiceMirror)

	var response struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.False(t, response.Success)
	assert.Contains(t, response.Message, "音色 ID")
	assert.Empty(t, adapter.callsWith("POST /v1/official-voices/mirrors/remove"))
}

func TestOfficialVoiceMirrorRelaysAnAdapterRefusal(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	adapter.mirrorCode = http.StatusConflict
	adapter.mirrorReply = `{"error":{"code":"slots_full","message":"官方克隆名额已满"}}`

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodPost,
		"/api/user/voice-tools/official-voices/mirrors", `{"voice_id":"site-1"}`, nil,
		CreateOfficialVoiceMirror)

	var response struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.False(t, response.Success)
	assert.Contains(t, response.Message, "名额已满")
	assert.Equal(t, []string{"POST /v1/official-voices/mirrors"}, adapter.callsWith("POST /v1/official-voices/mirrors"))
}

func TestGetOfficialVoiceMirrorsPassesThroughTheListingError(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	// A failed listing is reported in band: the route still answers 200, and
	// the UI turns this field into a warning instead of an empty all-clear.
	adapter.mirrorReply = `{"accounts":[],"voices":[],"official_error":"503"}`

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodGet,
		"/api/user/voice-tools/official-voices/mirrors", "", nil, GetOfficialVoiceMirrors)

	var response struct {
		Success bool `json:"success"`
		Data    struct {
			OfficialError string `json:"official_error"`
		} `json:"data"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	require.True(t, response.Success)
	assert.Equal(t, "503", response.Data.OfficialError)
}

func TestOfficialVoiceMirrorsRelayAnAdapterError(t *testing.T) {
	db, adapter, channel, _ := setupOfficialCloneTest(t, officialCloneQuota{})
	adapter.mirrorCode = http.StatusServiceUnavailable
	adapter.mirrorReply = `{"error":{"code":"upstream_unavailable","message":"官方语音服务暂时不可用"}}`

	recorder := callVoiceToolEndpoint(t, db, channel, http.MethodGet,
		"/api/user/voice-tools/official-voices/mirrors", "", nil, GetOfficialVoiceMirrors)

	var response struct {
		Success bool   `json:"success"`
		Message string `json:"message"`
	}
	require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
	assert.False(t, response.Success)
	assert.Contains(t, response.Message, "暂时不可用")
}

func TestNormalizeBilledMusicRequest(t *testing.T) {
	tests := []struct {
		name          string
		req           officialMusicRequest
		outputFormat  string
		wantSeconds   float64
		wantModel     string
		wantPath      string
		wantPayload   map[string]any
		absentPayload []string
		wantErr       string
	}{
		{
			name:        "prompt defaults to 30 seconds",
			req:         officialMusicRequest{Prompt: " jazzy piano "},
			wantSeconds: 30,
			wantModel:   "music_v2_5",
			wantPath:    "/v1/music",
			wantPayload: map[string]any{
				"prompt":          "jazzy piano",
				"music_length_ms": 30000,
			},
			absentPayload: []string{"composition_plan", "force_instrumental", "seed", "finetune_id", "respect_sections_durations", "store_for_inpainting", "sign_with_c2pa"},
		},
		{
			name:        "prompt honours the ten minute ceiling",
			req:         officialMusicRequest{Prompt: "epic orchestral suite", MusicLengthMS: 600000},
			wantSeconds: 600,
			wantModel:   "music_v2_5",
			wantPath:    "/v1/music",
			wantPayload: map[string]any{"music_length_ms": 600000},
		},
		{
			name:    "prompt below the minimum length is refused",
			req:     officialMusicRequest{Prompt: "too short", MusicLengthMS: 2999},
			wantErr: "3 秒",
		},
		{
			name:    "prompt above the ten minute ceiling is refused",
			req:     officialMusicRequest{Prompt: "too long", MusicLengthMS: 600001},
			wantErr: "10 分钟",
		},
		{
			name:    "prompt past the rune limit is refused",
			req:     officialMusicRequest{Prompt: strings.Repeat("长", 2001)},
			wantErr: "2000 个字符",
		},
		{
			name:        "force_instrumental rides along with a prompt",
			req:         officialMusicRequest{Prompt: "drums only", ForceInstrumental: true},
			wantSeconds: 30,
			wantModel:   "music_v2_5",
			wantPath:    "/v1/music",
			wantPayload: map[string]any{"force_instrumental": true},
		},
		{
			name:    "prompt and composition plan are mutually exclusive",
			req:     officialMusicRequest{Prompt: "song", CompositionPlan: json.RawMessage(`{"chunks":[{"duration_ms":30000}]}`)},
			wantErr: "二选一",
		},
		{
			name:    "a request without prompt or plan is refused",
			req:     officialMusicRequest{},
			wantErr: "请填写音乐描述或作曲计划",
		},
		{
			name:    "an unknown model is refused",
			req:     officialMusicRequest{Prompt: "song", ModelID: "music_v9"},
			wantErr: "不支持的音乐模型",
		},
		{
			name:        "a named model is forwarded",
			req:         officialMusicRequest{Prompt: "song", ModelID: "music_v1"},
			wantSeconds: 30,
			wantModel:   "music_v1",
			wantPath:    "/v1/music",
			wantPayload: map[string]any{"model_id": "music_v1"},
		},
		{
			name: "a composition plan commits to its chunk durations",
			req: officialMusicRequest{CompositionPlan: json.RawMessage(
				`{"chunks":[{"text":"[intro]","duration_ms":30000},{"duration_ms":45000}]}`)},
			wantSeconds: 75,
			wantModel:   "music_v2_5",
			wantPath:    "/v1/music",
			wantPayload: map[string]any{
				"composition_plan": map[string]any{
					"chunks": []any{
						map[string]any{"text": "[intro]", "duration_ms": float64(30000)},
						map[string]any{"duration_ms": float64(45000)},
					},
				},
			},
			absentPayload: []string{"prompt", "music_length_ms"},
		},
		{
			name: "music_v1 plan sections commit to their durations",
			req: officialMusicRequest{ModelID: "music_v1", CompositionPlan: json.RawMessage(
				`{"sections":[{"section_name":"verse","duration_ms":60000}]}`)},
			wantSeconds: 60,
			wantModel:   "music_v1",
			wantPath:    "/v1/music",
			wantPayload: map[string]any{"model_id": "music_v1"},
		},
		{
			name:    "a plan section below the upstream minimum is refused",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[{"duration_ms":2999}]}`)},
			wantErr: "3000 到 120000 毫秒",
		},
		{
			name:    "a plan section above two minutes is refused",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[{"duration_ms":120001}]}`)},
			wantErr: "3000 到 120000 毫秒",
		},
		{
			name:    "a fractional plan section duration is refused",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[{"duration_ms":3000.5}]}`)},
			wantErr: "3000 到 120000 毫秒",
		},
		{
			name:    "a plan section without a duration is refused",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[{"text":"[intro]"}]}`)},
			wantErr: "duration_ms",
		},
		{
			name:    "a plan past the section cap is refused",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[` + strings.TrimSuffix(strings.Repeat(`{"duration_ms":3000},`, 101), ",") + `]}`)},
			wantErr: "段落",
		},
		{
			name:    "a plan totalling more than ten minutes is refused",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[` + strings.TrimSuffix(strings.Repeat(`{"duration_ms":120000},`, 6), ",") + `]}`)},
			wantErr: "10 分钟",
		},
		{
			name:    "a plan cannot carry music_length_ms",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[{"duration_ms":30000}]}`), MusicLengthMS: 30000},
			wantErr: "music_length_ms 仅支持",
		},
		{
			name:    "a plan cannot carry force_instrumental",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`{"chunks":[{"duration_ms":30000}]}`), ForceInstrumental: true},
			wantErr: "force_instrumental 仅支持",
		},
		{
			name:    "a malformed plan body is refused",
			req:     officialMusicRequest{CompositionPlan: json.RawMessage(`"oops"`)},
			wantErr: "作曲计划格式不正确",
		},
		{
			name: "optional fields forward only when set",
			req: officialMusicRequest{
				Prompt:                   "song",
				Seed:                     intPtr(42),
				FinetuneID:               " ft_1 ",
				RespectSectionsDurations: boolPtr(false),
				StoreForInpainting:       boolPtr(true),
				SignWithC2PA:             boolPtr(false),
				WithTimestamps:           boolPtr(true),
			},
			wantSeconds: 30,
			wantModel:   "music_v2_5",
			wantPath:    "/v1/music",
			wantPayload: map[string]any{
				"seed":                       42,
				"finetune_id":                "ft_1",
				"respect_sections_durations": false,
				"store_for_inpainting":       true,
				"sign_with_c2pa":             false,
				"with_timestamps":            true,
			},
		},
		{
			name:          "absent optional fields stay out of the payload",
			req:           officialMusicRequest{Prompt: "song"},
			wantSeconds:   30,
			wantModel:     "music_v2_5",
			wantPath:      "/v1/music",
			absentPayload: []string{"seed", "finetune_id", "respect_sections_durations", "store_for_inpainting", "sign_with_c2pa"},
		},
		{
			name:         "output_format is appended as the upstream query",
			req:          officialMusicRequest{Prompt: "song"},
			outputFormat: "mp3_44100_128",
			wantSeconds:  30,
			wantModel:    "music_v2_5",
			wantPath:     "/v1/music?output_format=mp3_44100_128",
		},
		{
			name:         "an output_format with foreign characters is refused",
			req:          officialMusicRequest{Prompt: "song"},
			outputFormat: "mp3 44100",
			wantErr:      "output_format",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			billed, err := normalizeBilledMusicRequest(tt.req, tt.outputFormat)
			if tt.wantErr != "" {
				require.Error(t, err)
				assert.Contains(t, err.Error(), tt.wantErr)
				return
			}
			require.NoError(t, err)
			require.NotNil(t, billed)
			assert.Equal(t, tt.wantSeconds, billed.billSeconds)
			assert.Equal(t, tt.wantModel, billed.modelID)
			assert.Equal(t, tt.wantPath, billed.upstreamPath)
			for key, want := range tt.wantPayload {
				value, ok := billed.payload[key]
				require.True(t, ok, "payload should carry %s", key)
				assert.Equal(t, want, value)
			}
			for _, key := range tt.absentPayload {
				_, ok := billed.payload[key]
				assert.False(t, ok, "payload should not carry %s", key)
			}
		})
	}
}

func TestNormalizeMusicPlanRequest(t *testing.T) {
	tests := []struct {
		name    string
		req     musicPlanRequest
		want    map[string]any
		absent  []string
		wantErr string
	}{
		{
			name: "prompt with default model omits optional fields",
			req:  musicPlanRequest{Prompt: "  lofi beats to study  "},
			want: map[string]any{
				"prompt":   "lofi beats to study",
				"model_id": "music_v2_5",
			},
			absent: []string{"music_length_ms", "source_composition_plan"},
		},
		{
			name: "length, model and source plan are forwarded",
			req: musicPlanRequest{
				Prompt:                "make chorus louder",
				MusicLengthMS:         45000,
				ModelID:               "music_v1",
				SourceCompositionPlan: json.RawMessage(`{"sections":[{"section_name":"intro","duration_ms":15000}]}`),
			},
			want: map[string]any{
				"prompt":          "make chorus louder",
				"model_id":        "music_v1",
				"music_length_ms": 45000,
				"source_composition_plan": map[string]any{
					"sections": []any{
						map[string]any{"section_name": "intro", "duration_ms": float64(15000)},
					},
				},
			},
		},
		{
			name:    "empty prompt is refused",
			req:     musicPlanRequest{Prompt: "   "},
			wantErr: "请填写音乐描述",
		},
		{
			name:    "length below 3s is refused",
			req:     musicPlanRequest{Prompt: "short", MusicLengthMS: 2000},
			wantErr: "3 秒到 10 分钟",
		},
		{
			name:    "unknown model is refused",
			req:     musicPlanRequest{Prompt: "song", ModelID: "music_v99"},
			wantErr: "不支持的音乐模型",
		},
		{
			name:    "malformed source plan is refused",
			req:     musicPlanRequest{Prompt: "song", SourceCompositionPlan: json.RawMessage(`"bad"`)},
			wantErr: "作曲计划格式不正确",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := normalizeMusicPlanRequest(tt.req)
			if tt.wantErr != "" {
				require.Error(t, err)
				assert.Contains(t, err.Error(), tt.wantErr)
				return
			}
			require.NoError(t, err)
			for k, v := range tt.want {
				assert.Equal(t, v, got[k])
			}
			for _, k := range tt.absent {
				_, exists := got[k]
				assert.False(t, exists, "payload should not carry %s", k)
			}
		})
	}
}

func TestMusicEndpointModeHelpers(t *testing.T) {
	assert.Equal(t, "/v1/music", musicEndpointStandard.withQuery(""))
	assert.Equal(t, "/v1/music/stream?output_format=opus_48000_128", musicEndpointStream.withQuery("opus_48000_128"))
	assert.Equal(t, "/v1/music/detailed?output_format=mp3_44100_192", musicEndpointDetailed.withQuery("mp3_44100_192"))
	assert.True(t, musicEndpointDetailed.isAllowedContentType("multipart/mixed; boundary=abc"))
	assert.False(t, musicEndpointDetailed.isAllowedContentType("audio/mpeg"))
	assert.True(t, musicEndpointStream.isAllowedContentType("audio/mpeg"))
}

func TestNormalizeStemVariationID(t *testing.T) {
	tests := []struct {
		name    string
		raw     string
		want    string
		wantErr string
	}{
		{name: "empty defaults to six stems", raw: "", want: "six_stems_v1"},
		{name: "two stems accepted", raw: " two_stems_v1 ", want: "two_stems_v1"},
		{name: "six stems accepted", raw: "six_stems_v1", want: "six_stems_v1"},
		{name: "unknown variation rejected", raw: "four_stems_v1", wantErr: "不支持的分轨模式"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := normalizeStemVariationID(tt.raw)
			if tt.wantErr != "" {
				require.Error(t, err)
				assert.Contains(t, err.Error(), tt.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tt.want, got)
		})
	}
}

func intPtr(value int) *int {
	return &value
}

func boolPtr(value bool) *bool {
	return &value
}
