package common

import (
	"crypto/sha256"
	"crypto/subtle"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
)

type verificationValue struct {
	digest [sha256.Size]byte
	time   time.Time
}

const (
	EmailVerificationPurpose = "v"
	PasswordResetPurpose     = "r"
	passwordResetResendDelay = 30 * time.Second
)

var verificationMutex sync.Mutex
var verificationMap map[string]verificationValue
var verificationMapMaxSize = 10
var VerificationValidMinutes = 10

func GenerateVerificationCode(length int) string {
	code := uuid.New().String()
	code = strings.Replace(code, "-", "", -1)
	if length == 0 {
		return code
	}
	return code[:length]
}

func RegisterVerificationCodeWithKey(key string, code string, purpose string) bool {
	digest := sha256.Sum256([]byte(code))
	verificationMutex.Lock()
	defer verificationMutex.Unlock()
	mapKey := purpose + key
	now := time.Now()
	if previous, exists := verificationMap[mapKey]; purpose == PasswordResetPurpose && exists && now.Sub(previous.time) < passwordResetResendDelay {
		return false
	}
	verificationMap[mapKey] = verificationValue{digest: digest, time: now}
	if len(verificationMap) > verificationMapMaxSize {
		removeExpiredPairs()
	}
	return true
}

func VerifyCodeWithKey(key string, code string, purpose string) bool {
	digest := sha256.Sum256([]byte(code))
	verificationMutex.Lock()
	defer verificationMutex.Unlock()
	return verificationCodeMatches(purpose+key, digest)
}

// ConsumeVerificationCodeWithKey checks and removes a valid challenge while
// holding the same lock so concurrent requests cannot both use it.
func ConsumeVerificationCodeWithKey(key string, code string, purpose string) bool {
	digest := sha256.Sum256([]byte(code))
	verificationMutex.Lock()
	defer verificationMutex.Unlock()
	mapKey := purpose + key
	if !verificationCodeMatches(mapKey, digest) {
		return false
	}
	delete(verificationMap, mapKey)
	return true
}

// Callers must hold verificationMutex.
func verificationCodeMatches(key string, digest [sha256.Size]byte) bool {
	value, exists := verificationMap[key]
	return subtle.ConstantTimeCompare(digest[:], value.digest[:]) == 1 &&
		exists && time.Since(value.time) < time.Duration(VerificationValidMinutes)*time.Minute
}

func DeleteKey(key string, purpose string) {
	verificationMutex.Lock()
	defer verificationMutex.Unlock()
	delete(verificationMap, purpose+key)
}

// no lock inside, so the caller must lock the verificationMap before calling!
func removeExpiredPairs() {
	now := time.Now()
	for key := range verificationMap {
		if int(now.Sub(verificationMap[key].time).Seconds()) >= VerificationValidMinutes*60 {
			delete(verificationMap, key)
		}
	}
}

func init() {
	verificationMutex.Lock()
	defer verificationMutex.Unlock()
	verificationMap = make(map[string]verificationValue)
}
