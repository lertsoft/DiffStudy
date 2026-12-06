package skills

import (
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
	"sync"

	"diffstudy-go/internal/git"
)

// HashDiffs is a stable content hash of a set of diffs (names, flags, lines).
func HashDiffs(diffs []git.ParsedDiff) string {
	h := sha256.New()
	for _, d := range diffs {
		fmt.Fprintf(h, "%s\x00%s\x00%t%t%t\n", d.OldFile, d.NewFile, d.IsNew, d.IsDeleted, d.IsRenamed)
		for _, hunk := range d.Hunks {
			fmt.Fprintf(h, "%s\n", hunk.Header)
			for _, line := range hunk.Lines {
				first := ""
				if line.Type != "" {
					first = string(line.Type)[:1]
				}
				fmt.Fprintf(h, "%s%s\n", first, line.Content)
			}
		}
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// CacheKey identifies one cached run.
type CacheKey struct {
	Model    string
	SkillID  string
	DiffHash string
	Format   string
	Theme    string
	Focus    string
	// Variant is a prompt variant, e.g. `check` for an audit asked for a merge verdict.
	Variant string
}

// String includes model identity before the diff and prompt fields.
func (k CacheKey) String() string {
	key := strings.Join([]string{k.Model, k.SkillID, k.DiffHash, k.Format, k.Theme, k.Focus}, "|")
	if k.Variant != "" {
		key += "|" + k.Variant
	}
	return key
}

type cacheItem[T any] struct {
	key   string
	value T
}

// ResultCache is a small, concurrency-safe LRU cache.
type ResultCache[T any] struct {
	mu      sync.Mutex
	max     int
	order   *list.List
	entries map[string]*list.Element
}

// NewResultCache makes a cache holding up to max entries.
func NewResultCache[T any](max int) *ResultCache[T] {
	return &ResultCache[T]{max: max, order: list.New(), entries: map[string]*list.Element{}}
}

// Get returns the value and marks it recently used.
func (c *ResultCache[T]) Get(key string) (T, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var zero T
	el, ok := c.entries[key]
	if !ok {
		return zero, false
	}
	c.order.MoveToBack(el)
	return el.Value.(*cacheItem[T]).value, true
}

// Set stores a value, evicting the least recently used ones.
func (c *ResultCache[T]) Set(key string, value T) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[key]; ok {
		c.order.Remove(el)
	}
	c.entries[key] = c.order.PushBack(&cacheItem[T]{key: key, value: value})
	for c.order.Len() > c.max {
		oldest := c.order.Front()
		c.order.Remove(oldest)
		delete(c.entries, oldest.Value.(*cacheItem[T]).key)
	}
}

// Has reports whether key is cached, without touching its order.
func (c *ResultCache[T]) Has(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.entries[key]
	return ok
}

// ValuesMatching returns values whose key matches, least recently used first.
func (c *ResultCache[T]) ValuesMatching(match func(key string) bool) []T {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := []T{}
	for el := c.order.Front(); el != nil; el = el.Next() {
		item := el.Value.(*cacheItem[T])
		if match(item.key) {
			out = append(out, item.value)
		}
	}
	return out
}

// Clear empties the cache.
func (c *ResultCache[T]) Clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.order.Init()
	c.entries = map[string]*list.Element{}
}

// Len is the number of cached entries.
func (c *ResultCache[T]) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.order.Len()
}
