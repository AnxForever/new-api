package controller

import (
	"bytes"
	"context"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/model"
)

// The voice picker asks the adapter for the same two listings on every page
// view: GET /v1/voices and GET /v1/voices/library. The adapter caches the
// provider's account listing for five minutes, so the first visitor after that
// window waited a full upstream round trip (one to two seconds on a phone)
// before any voice appeared. The listings are identical for every site user —
// the adapter is reached with the channel key, and per-user filtering happens
// here afterwards — so one shared copy serves everybody.
//
// A copy younger than voiceCatalogFreshFor is served as is. An older copy is
// still served immediately while one background request replaces it, so the
// picker never waits on the provider while traffic keeps the copy warm. A copy
// older than voiceCatalogStaleFor is dropped and fetched in the foreground.
// Any non-GET adapter call (clone, delete, rename, stow, library add…) clears
// every copy, so a change the user just made shows on the next load.
var (
	voiceCatalogFreshFor = 30 * time.Second
	voiceCatalogStaleFor = 30 * time.Minute
	// A listing with a clone still processing is being polled by the studio,
	// which waits for it to turn 已完成; keep that copy only briefly.
	voiceCatalogBusyFreshFor = 3 * time.Second
)

const (
	voiceCatalogCacheMax       = 256
	voiceCatalogRefreshTimeout = 60 * time.Second
)

type voiceCatalogEntry struct {
	payload    []byte
	fetchedAt  time.Time
	refreshing bool
	busy       bool
}

type voiceCatalogStore struct {
	mu         sync.Mutex
	generation uint64
	entries    map[string]*voiceCatalogEntry
}

var voiceCatalogCache = &voiceCatalogStore{entries: map[string]*voiceCatalogEntry{}}

func voiceCatalogKey(channel *model.Channel, path string) string {
	return strconv.Itoa(channel.Id) + "|" + path
}

// invalidateVoiceCatalogCache drops every cached listing. Bumping the
// generation also discards any refresh that was already in flight, because its
// answer may predate the write.
func invalidateVoiceCatalogCache() {
	voiceCatalogCache.mu.Lock()
	voiceCatalogCache.generation++
	voiceCatalogCache.entries = map[string]*voiceCatalogEntry{}
	voiceCatalogCache.mu.Unlock()
}

func (s *voiceCatalogStore) store(key string, generation uint64, payload []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.generation != generation {
		return
	}
	if _, ok := s.entries[key]; !ok && len(s.entries) >= voiceCatalogCacheMax {
		var oldestKey string
		var oldest time.Time
		for k, entry := range s.entries {
			if oldestKey == "" || entry.fetchedAt.Before(oldest) {
				oldestKey, oldest = k, entry.fetchedAt
			}
		}
		delete(s.entries, oldestKey)
	}
	s.entries[key] = &voiceCatalogEntry{
		payload:   payload,
		fetchedAt: time.Now(),
		busy:      bytes.Contains(payload, []byte(`"processing"`)),
	}
}

func (s *voiceCatalogStore) refresh(channel *model.Channel, path string, key string, generation uint64) {
	ctx, cancel := context.WithTimeout(context.Background(), voiceCatalogRefreshTimeout)
	defer cancel()
	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodGet, path, nil, "")
	if err == nil && status >= 200 && status < 300 {
		s.store(key, generation, payload)
		return
	}
	// Keep serving the old copy; the next request past the fresh window will
	// try again.
	s.mu.Lock()
	if entry, ok := s.entries[key]; ok && s.generation == generation {
		entry.refreshing = false
	}
	s.mu.Unlock()
}

// cachedVoiceAdapterGet answers a read-only adapter listing from the shared
// copy when it can. Only 2xx answers are kept; an error or a refusal is passed
// straight through and never cached.
func cachedVoiceAdapterGet(ctx context.Context, channel *model.Channel, path string) (int, []byte, error) {
	key := voiceCatalogKey(channel, path)
	s := voiceCatalogCache
	s.mu.Lock()
	generation := s.generation
	entry, ok := s.entries[key]
	if ok {
		age := time.Since(entry.fetchedAt)
		freshFor := voiceCatalogFreshFor
		if entry.busy {
			freshFor = voiceCatalogBusyFreshFor
		}
		if age < freshFor {
			payload := entry.payload
			s.mu.Unlock()
			return http.StatusOK, payload, nil
		}
		if age < voiceCatalogStaleFor {
			payload := entry.payload
			if !entry.refreshing {
				entry.refreshing = true
				go s.refresh(channel, path, key, generation)
			}
			s.mu.Unlock()
			return http.StatusOK, payload, nil
		}
		delete(s.entries, key)
	}
	s.mu.Unlock()

	status, payload, err := voiceAdapterRequest(ctx, channel, http.MethodGet, path, nil, "")
	if err == nil && status >= 200 && status < 300 {
		s.store(key, generation, payload)
	}
	return status, payload, err
}
