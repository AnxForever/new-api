package assistant

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

var (
	ErrSupportImageTooLarge = errors.New("support image exceeds the size limit")
	ErrSupportImageNotFound = errors.New("support image not found")
	ErrSupportImagePath     = errors.New("invalid support image path")
)

var supportImagePathPattern = regexp.MustCompile(`^[0-9]+/[0-9a-f-]{36}\.(png|jpg|webp)$`)

// SupportDir prefers the container volume mounted at /data, matching the
// voice-history store, and falls back to a working-directory folder locally.
func SupportDir() string {
	if dir := strings.TrimSpace(os.Getenv("ASSISTANT_SUPPORT_DIR")); dir != "" {
		return dir
	}
	if info, err := os.Stat("/data"); err == nil && info.IsDir() {
		return filepath.Join("/data", "assistant-support")
	}
	return filepath.Join("data", "assistant-support")
}

// SaveSupportImage writes one screenshot and returns its path relative to
// SupportDir. The caller stores that relative path in the ticket row; absolute
// paths never leave the server.
func SaveSupportImage(userId int, contentType string, data []byte) (string, error) {
	if userId <= 0 {
		return "", errors.New("invalid user id")
	}
	if len(data) == 0 {
		return "", errors.New("support image is empty")
	}
	if len(data) > MaxSupportImageBytes {
		return "", ErrSupportImageTooLarge
	}
	ext, ok := SupportImageExt(contentType)
	if !ok {
		return "", errors.New("unsupported support image type")
	}
	rel := filepath.ToSlash(filepath.Join(strconv.Itoa(userId), uuid.NewString()+"."+ext))
	abs, ok := SupportImagePath(rel)
	if !ok {
		return "", ErrSupportImagePath
	}
	dir := filepath.Dir(abs)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", fmt.Errorf("create support dir: %w", err)
	}
	temp, err := os.CreateTemp(dir, "support-*.tmp")
	if err != nil {
		return "", fmt.Errorf("create support image: %w", err)
	}
	name := temp.Name()
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		os.Remove(name)
		return "", fmt.Errorf("write support image: %w", err)
	}
	if err := temp.Close(); err != nil {
		os.Remove(name)
		return "", fmt.Errorf("close support image: %w", err)
	}
	if err := os.Chmod(name, 0o640); err != nil {
		os.Remove(name)
		return "", fmt.Errorf("chmod support image: %w", err)
	}
	if err := os.Rename(name, abs); err != nil {
		os.Remove(name)
		return "", fmt.Errorf("store support image: %w", err)
	}
	return rel, nil
}

// SupportImagePath resolves a stored relative path and refuses anything that
// could escape its per-user directory.
func SupportImagePath(rel string) (string, bool) {
	clean := filepath.ToSlash(filepath.Clean(strings.TrimSpace(rel)))
	if !supportImagePathPattern.MatchString(clean) {
		return "", false
	}
	root := SupportDir()
	abs := filepath.Join(root, filepath.FromSlash(clean))
	relToRoot, err := filepath.Rel(root, abs)
	if err != nil || strings.HasPrefix(relToRoot, "..") || filepath.IsAbs(relToRoot) {
		return "", false
	}
	return abs, true
}

func DeleteSupportImage(rel string) error {
	abs, ok := SupportImagePath(rel)
	if !ok {
		return ErrSupportImagePath
	}
	if err := os.Remove(abs); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("delete support image: %w", err)
	}
	return nil
}

func ReadSupportImage(rel string) ([]byte, error) {
	abs, ok := SupportImagePath(rel)
	if !ok {
		return nil, ErrSupportImagePath
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrSupportImageNotFound
		}
		return nil, fmt.Errorf("read support image: %w", err)
	}
	return data, nil
}
