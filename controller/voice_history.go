package controller

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const (
	maxVoiceHistoryTextRunes = 20000
	voiceHistoryKeepPerUser  = 60
	voiceHistoryListLimit    = 24
	voiceShareTokenBytes     = 32
)

type voiceGenerationItem struct {
	Id           string `json:"id"`
	Text         string `json:"text"`
	Model        string `json:"model"`
	VoiceId      string `json:"voice_id"`
	VoiceName    string `json:"voice_name"`
	SegmentIndex int    `json:"segment_index"`
	SegmentTotal int    `json:"segment_total"`
	ShareToken   string `json:"share_token,omitempty"`
	SizeBytes    int64  `json:"size_bytes"`
	CreatedAt    int64  `json:"created_at"`
}

func voiceGenerationItemFrom(record *model.VoiceGeneration) voiceGenerationItem {
	return voiceGenerationItem{
		Id:           record.Id,
		Text:         record.Text,
		Model:        record.Model,
		VoiceId:      record.VoiceId,
		VoiceName:    record.VoiceName,
		SegmentIndex: record.SegmentIndex,
		SegmentTotal: record.SegmentTotal,
		ShareToken:   record.ShareToken,
		SizeBytes:    record.SizeBytes,
		CreatedAt:    record.CreatedAt,
	}
}

func randomVoiceShareToken() (string, error) {
	buffer := make([]byte, voiceShareTokenBytes)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return hex.EncodeToString(buffer), nil
}

// ListVoiceGenerations returns the current user's newest saved clips. Audio is
// fetched separately so this response stays small.
func ListVoiceGenerations(c *gin.Context) {
	records, err := model.ListVoiceGenerations(c.GetInt("id"), voiceHistoryListLimit)
	if err != nil {
		common.ApiErrorMsg(c, "生成记录没加载出来，刷新页面再试一次")
		return
	}
	items := make([]voiceGenerationItem, 0, len(records))
	for i := range records {
		items = append(items, voiceGenerationItemFrom(&records[i]))
	}
	common.ApiSuccess(c, items)
}

// CreateVoiceGeneration stores the audio produced by /v1/audio/speech. The
// browser uploads the blob after synthesis, so a storage failure only loses
// the history entry, never the clip the user just heard.
func CreateVoiceGeneration(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(
		c.Writer,
		c.Request.Body,
		service.MaxVoiceAudioBytes+(1<<20),
	)
	if err := c.Request.ParseMultipartForm(1 << 20); err != nil {
		common.ApiErrorMsg(c, "音频保存失败：文件太大或格式不对，请重新生成后再试")
		return
	}
	fileHeader, err := c.FormFile("audio")
	if err != nil {
		common.ApiErrorMsg(c, "没有收到音频文件，请重新生成一次")
		return
	}
	file, err := fileHeader.Open()
	if err != nil {
		common.ApiErrorMsg(c, "音频读取失败，请重新生成一次")
		return
	}
	defer file.Close()
	audio, err := io.ReadAll(io.LimitReader(file, service.MaxVoiceAudioBytes+1))
	if err != nil {
		common.ApiErrorMsg(c, "音频读取失败，请重新生成一次")
		return
	}
	if len(audio) == 0 {
		common.ApiErrorMsg(c, "音频是空的，请重新生成一次")
		return
	}
	if len(audio) > service.MaxVoiceAudioBytes {
		common.ApiErrorMsg(c, "这段音频太大，存不进生成记录（不影响试听和下载）")
		return
	}

	text := strings.TrimSpace(c.PostForm("text"))
	if text == "" {
		common.ApiErrorMsg(c, "没有找到这次生成的文字，请重新输入后再生成")
		return
	}
	if utf8.RuneCountInString(text) > maxVoiceHistoryTextRunes {
		common.ApiErrorMsg(c, "文字太长，存不进生成记录（不影响试听和下载）")
		return
	}
	modelName := strings.TrimSpace(c.PostForm("model"))
	voiceId := strings.TrimSpace(c.PostForm("voice_id"))
	if modelName == "" || voiceId == "" {
		common.ApiErrorMsg(c, "缺少模型或音色，请重新选择后再生成")
		return
	}

	record := &model.VoiceGeneration{
		Id:           uuid.NewString(),
		UserId:       c.GetInt("id"),
		Text:         text,
		Model:        modelName,
		VoiceId:      voiceId,
		VoiceName:    strings.TrimSpace(c.PostForm("voice_name")),
		SegmentIndex: parseVoiceHistoryIndex(c.PostForm("segment_index")),
		SegmentTotal: parseVoiceHistoryIndex(c.PostForm("segment_total")),
		MimeType:     "audio/mpeg",
		SizeBytes:    int64(len(audio)),
		CreatedAt:    common.GetTimestamp(),
	}
	if err := service.SaveVoiceAudio(record.UserId, record.Id, audio); err != nil {
		common.SysError("failed to save voice history audio: " + err.Error())
		common.ApiErrorMsg(c, "音频没保存成功，请稍后再试")
		return
	}
	if err := model.CreateVoiceGeneration(record); err != nil {
		_ = service.DeleteVoiceAudio(record.UserId, record.Id)
		common.ApiErrorMsg(c, "音频没保存成功，请稍后再试")
		return
	}

	if stale, err := model.PruneVoiceGenerations(record.UserId, voiceHistoryKeepPerUser); err != nil {
		common.SysError("failed to prune voice history: " + err.Error())
	} else {
		for i := range stale {
			if err := service.DeleteVoiceAudio(stale[i].UserId, stale[i].Id); err != nil {
				common.SysError("failed to delete voice history audio: " + err.Error())
			}
		}
	}

	common.ApiSuccess(c, voiceGenerationItemFrom(record))
}

func parseVoiceHistoryIndex(raw string) int {
	value := 0
	for _, char := range strings.TrimSpace(raw) {
		if char < '0' || char > '9' {
			return 0
		}
		value = value*10 + int(char-'0')
		if value > 10000 {
			return 0
		}
	}
	return value
}

// GetVoiceGenerationAudio streams an owned clip. The dashboard authenticates
// with a bearer token, so the frontend downloads this as a blob instead of
// pointing an <audio> element at it.
func GetVoiceGenerationAudio(c *gin.Context) {
	record, err := model.GetVoiceGeneration(c.GetInt("id"), strings.TrimSpace(c.Param("id")))
	if err != nil {
		common.ApiErrorMsg(c, "音频加载失败，请刷新页面再试")
		return
	}
	if record == nil {
		c.Status(http.StatusNotFound)
		return
	}
	writeVoiceAudio(c, record)
}

// GetSharedVoiceAudio serves a clip through its revocation-capable share
// token. It is deliberately unauthenticated so the copied link works for
// anyone, and the token is cleared when the owner stops sharing.
func GetSharedVoiceAudio(c *gin.Context) {
	token := strings.TrimSpace(c.Param("token"))
	if len(token) != voiceShareTokenBytes*2 {
		c.Status(http.StatusNotFound)
		return
	}
	record, err := model.GetVoiceGenerationByShareToken(token)
	if err != nil {
		common.ApiErrorMsg(c, "音频加载失败，请刷新页面再试")
		return
	}
	if record == nil {
		c.Status(http.StatusNotFound)
		return
	}
	writeVoiceAudio(c, record)
}

func writeVoiceAudio(c *gin.Context, record *model.VoiceGeneration) {
	audio, err := service.ReadVoiceAudio(record.UserId, record.Id)
	if err != nil {
		if errors.Is(err, service.ErrVoiceAudioNotFound) {
			c.Status(http.StatusNotFound)
			return
		}
		common.ApiErrorMsg(c, "音频加载失败，请刷新页面再试")
		return
	}
	c.Header("Content-Type", "audio/mpeg")
	c.Header("Content-Disposition", `inline; filename="speech-`+record.Id+`.mp3"`)
	c.Header("Cache-Control", "private, max-age=3600")
	c.Data(http.StatusOK, "audio/mpeg", audio)
}

func ShareVoiceGeneration(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	record, err := model.GetVoiceGeneration(c.GetInt("id"), id)
	if err != nil {
		common.ApiErrorMsg(c, "没有找到这条生成记录，可能已经被删除了")
		return
	}
	if record == nil {
		c.Status(http.StatusNotFound)
		return
	}
	token := record.ShareToken
	if token == "" {
		token, err = randomVoiceShareToken()
		if err != nil {
			common.ApiErrorMsg(c, "分享链接生成失败，请稍后再试")
			return
		}
		found, err := model.UpdateVoiceGenerationShareToken(record.UserId, record.Id, token)
		if err != nil || !found {
			common.ApiErrorMsg(c, "分享链接生成失败，请稍后再试")
			return
		}
	}
	common.ApiSuccess(c, gin.H{"share_token": token})
}

func UnshareVoiceGeneration(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	found, err := model.UpdateVoiceGenerationShareToken(c.GetInt("id"), id, "")
	if err != nil || !found {
		common.ApiErrorMsg(c, "停止分享没成功，请刷新页面再试")
		return
	}
	common.ApiSuccess(c, nil)
}

func DeleteVoiceGeneration(c *gin.Context) {
	id := strings.TrimSpace(c.Param("id"))
	record, err := model.GetVoiceGeneration(c.GetInt("id"), id)
	if err != nil {
		common.ApiErrorMsg(c, "没有找到这条生成记录，可能已经被删除了")
		return
	}
	if record == nil {
		c.Status(http.StatusNotFound)
		return
	}
	if err := service.DeleteVoiceAudio(record.UserId, record.Id); err != nil {
		common.SysError("failed to delete voice history audio: " + err.Error())
	}
	deleted, err := model.DeleteVoiceGeneration(record.UserId, record.Id)
	if err != nil || !deleted {
		common.ApiErrorMsg(c, "删除没成功，请刷新页面再试")
		return
	}
	common.ApiSuccess(c, nil)
}
