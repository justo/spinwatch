package iocapture

import (
	"testing"
	"time"
)

func TestIdentityCacheIsBoundedAndEvictsTheLeastRecentlyUsed(t *testing.T) {
	var c identityCache[int, int]
	now := time.Unix(5000, 0)
	for key := range identityCap {
		c.put(key, key, now)
	}
	if c.get(0, now) == nil {
		t.Fatal("entry missing below capacity")
	}
	c.put(identityCap, identityCap, now)
	if len(c.byKey) != identityCap || c.recent.Len() != identityCap {
		t.Fatalf("entries = %d, list = %d, want %d", len(c.byKey), c.recent.Len(), identityCap)
	}
	if c.get(1, now) != nil || c.get(0, now) == nil || c.get(identityCap, now) == nil {
		t.Error("a busy entry was evicted before the least recently used one")
	}
	c.put(identityCap, -1, now)
	if got := c.get(identityCap, now); len(c.byKey) != identityCap || got == nil || *got != -1 {
		t.Error("replacing a value evicted another entry or kept the old value")
	}
}
