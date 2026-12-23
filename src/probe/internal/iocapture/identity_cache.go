package iocapture

import (
	"container/list"
	"time"
)

const (
	identityIdle = 15 * time.Minute
	identityCap  = 16384
)

type identityCache[K comparable, V any] struct {
	byKey  map[K]*list.Element
	recent list.List
}

type cachedIdentity[K comparable, V any] struct {
	key   K
	value V
	seen  time.Time
}

func (c *identityCache[K, V]) get(key K, now time.Time) *V {
	e := c.byKey[key]
	if e == nil {
		return nil
	}
	item := e.Value.(*cachedIdentity[K, V])
	item.seen = now
	c.recent.MoveToFront(e)
	return &item.value
}

func (c *identityCache[K, V]) put(key K, value V, now time.Time) *V {
	return c.putBounded(key, value, now, identityCap)
}

func (c *identityCache[K, V]) putBounded(key K, value V, now time.Time, capacity int) *V {
	if entry := c.get(key, now); entry != nil {
		*entry = value
		return entry
	}
	if c.byKey == nil {
		c.byKey = make(map[K]*list.Element)
	}
	if len(c.byKey) >= capacity {
		c.remove(c.recent.Back())
	}
	item := &cachedIdentity[K, V]{key: key, value: value, seen: now}
	c.byKey[key] = c.recent.PushFront(item)
	return &item.value
}

func (c *identityCache[K, V]) expire(now time.Time) {
	for oldest := c.recent.Back(); oldest != nil; oldest = c.recent.Back() {
		if now.Sub(oldest.Value.(*cachedIdentity[K, V]).seen) < identityIdle {
			break
		}
		c.remove(oldest)
	}
}

func (c *identityCache[K, V]) remove(e *list.Element) {
	delete(c.byKey, e.Value.(*cachedIdentity[K, V]).key)
	c.recent.Remove(e)
}
