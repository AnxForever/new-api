package service

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// MaxVoiceAudioBytes matches the adapter's per-request download cap. A clip
// larger than this is still playable in the browser but is not kept in cloud
// history.
const MaxVoiceAudioBytes = 32 << 20

var (
	ErrVoiceAudioTooLarge = errors.New("voice audio exceeds the history size limit")
	ErrVoiceAudioNotFound = errors.New("voice audio not found")
)

var voiceGenerationIDPattern = regexp.MustCompile(`^[0-9a-f-]{36}$`)

// VoiceHistoryDir is exported for diagnostics and tests. It prefers the
// container volume mounted at /data, matching the published compose file, and
// falls back to a working-directory folder for local runs.
func VoiceHistoryDir() string {
	if dir := strings.TrimSpace(os.Getenv("VOICE_HISTORY_DIR")); dir != "" {
		return dir
	}
	if info, err := os.Stat("/data"); err == nil && info.IsDir() {
		return filepath.Join("/data", "voice-history")
	}
	return filepath.Join("data", "voice-history")
}

func voiceAudioPath(userId int, id string) (string, error) {
	if userId <= 0 {
		return "", errors.New("invalid user id")
	}
	if !voiceGenerationIDPattern.MatchString(id) {
		return "", errors.New("invalid voice generation id")
	}
	return filepath.Join(VoiceHistoryDir(), strconv.Itoa(userId), id+".mp3"), nil
}

func SaveVoiceAudio(userId int, id string, audio []byte) error {
	if len(audio) == 0 {
		return errors.New("voice audio is empty")
	}
	if len(audio) > MaxVoiceAudioBytes {
		return ErrVoiceAudioTooLarge
	}
	path, err := voiceAudioPath(userId, id)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("create voice history dir: %w", err)
	}
	temp, err := os.CreateTemp(dir, "audio-*.tmp")
	if err != nil {
		return fmt.Errorf("create voice audio file: %w", err)
	}
	name := temp.Name()
	if _, err := temp.Write(audio); err != nil {
		temp.Close()
		os.Remove(name)
		return fmt.Errorf("write voice audio: %w", err)
	}
	if err := temp.Close(); err != nil {
		os.Remove(name)
		return fmt.Errorf("close voice audio: %w", err)
	}
	if err := os.Chmod(name, 0o640); err != nil {
		os.Remove(name)
		return fmt.Errorf("chmod voice audio: %w", err)
	}
	if err := os.Rename(name, path); err != nil {
		os.Remove(name)
		return fmt.Errorf("store voice audio: %w", err)
	}
	return nil
}

func ReadVoiceAudio(userId int, id string) ([]byte, error) {
	path, err := voiceAudioPath(userId, id)
	if err != nil {
		return nil, ErrVoiceAudioNotFound
	}
	audio, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrVoiceAudioNotFound
		}
		return nil, fmt.Errorf("read voice audio: %w", err)
	}
	return audio, nil
}

func DeleteVoiceAudio(userId int, id string) error {
	path, err := voiceAudioPath(userId, id)
	if err != nil {
		return nil
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("delete voice audio: %w", err)
	}
	return nil
}
