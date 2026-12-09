package capture

import "time"

type coalesceKey struct {
	pid   int
	mount mountKey
	path  string // set only when the mount id is unreadable
	op    string
}

// coalescer holds the keys already recorded in one wall-clock second: core
// counts distinct seconds, so one event per key per second is all it needs (#646).
type coalescer struct {
	second int64
	keys   map[coalesceKey]struct{}
}

func (c *coalescer) has(key coalesceKey, at time.Time) bool {
	if second := at.Unix(); second != c.second {
		c.second = second
		clear(c.keys)
	}
	_, ok := c.keys[key]
	return ok
}

// add records key in the second of the preceding has.
func (c *coalescer) add(key coalesceKey) {
	if c.keys == nil {
		c.keys = make(map[coalesceKey]struct{})
	}
	c.keys[key] = struct{}{}
}
