package assistant

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSanitizeSupportTextRedactsCredentials(t *testing.T) {
	secret := "sk-" + strings.Repeat("a", 48)
	bearer := "Bearer abcdefghijklmnopqrstuvwxyz"
	opaque := strings.Repeat("Z", 48)
	text := SanitizeSupportText("  key="+secret+" auth="+bearer+" token="+opaque+"  ", 2000)
	assert.NotContains(t, text, secret)
	assert.NotContains(t, text, opaque)
	assert.NotContains(t, text, "abcdefghijklmnopqrstuvwxyz")
	assert.Contains(t, text, "Bearer [redacted]")
}

func TestSanitizeSupportTextTruncatesByRunes(t *testing.T) {
	assert.Equal(t, "abcd", SanitizeSupportText("abcdefgh", 4))
	assert.Equal(t, "中文测", SanitizeSupportText("中文测试内容", 3))
	assert.Equal(t, "prefix", SanitizeSupportText("prefix", 0), "a non-positive budget keeps the text")
	assert.Empty(t, SanitizeSupportText("   ", 10))
}

func TestSupportImagePathRejectsEscapesAndMalformedNames(t *testing.T) {
	root := t.TempDir()
	t.Setenv("ASSISTANT_SUPPORT_DIR", root)
	valid := filepath.ToSlash(filepath.Join("7", uuid.NewString()+".png"))
	abs, ok := SupportImagePath(valid)
	require.True(t, ok)
	assert.Equal(t, filepath.Join(root, filepath.FromSlash(valid)), abs)

	for _, bad := range []string{
		"",
		"7/../../etc/passwd",
		"../7/" + uuid.NewString() + ".png",
		"/etc/passwd",
		filepath.Join(root, valid),
		"7/" + uuid.NewString() + ".gif",
		"seven/" + uuid.NewString() + ".png",
		"7/" + uuid.NewString(),
		"7/sub/" + uuid.NewString() + ".png",
	} {
		_, ok := SupportImagePath(bad)
		assert.False(t, ok, "must reject %q", bad)
	}
}

func TestSaveAndDeleteSupportImageStaysInsideRoot(t *testing.T) {
	root := t.TempDir()
	t.Setenv("ASSISTANT_SUPPORT_DIR", root)
	png := []byte("\x89PNG\r\n\x1a\n0000")
	rel, err := SaveSupportImage(42, "image/png", png)
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(rel, "42/"), rel)
	stored, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	require.NoError(t, err)
	assert.Equal(t, png, stored)
	require.NoError(t, DeleteSupportImage(rel))
	_, statErr := os.Stat(filepath.Join(root, filepath.FromSlash(rel)))
	assert.True(t, os.IsNotExist(statErr))
	_, err = SaveSupportImage(42, "image/gif", png)
	assert.Error(t, err, "unknown content types are refused")
}
