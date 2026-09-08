package attachments

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"
)

func testLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func mountTable() map[string]string {
	return map[string]string{
		"/mnt/pool2":       "pool2",
		"/mnt/pool2/media": "pool2/media",
	}
}

func smbShare(names ...string) []Attachment {
	return []Attachment{{Type: "SMB Share", Service: "cifs", Names: names}}
}

func byPath(answers map[string][]Attachment) FetchFn {
	return func(_ context.Context, path string) ([]Attachment, error) { return answers[path], nil }
}

func TestFacts_ReportsOnlyDatasetsSomethingUses(t *testing.T) {
	c := NewCollector(mountTable, byPath(map[string][]Attachment{"/mnt/pool2/media": smbShare("Media")}), testLog())

	facts, _ := c.Facts()
	if len(facts) != 1 {
		t.Fatalf("facts = %+v, want only the dataset with an attachment", facts)
	}
	if facts[0].Dataset != "pool2/media" || facts[0].Path != "/mnt/pool2/media" {
		t.Errorf("fact = %+v, want the dataset and the mountpoint it was matched on", facts[0])
	}
	if facts[0].Attachments[0].Names[0] != "Media" {
		t.Errorf("attachments = %+v, want the operator's own name", facts[0].Attachments)
	}
}

// Core retires by absence, so half an answer would delete every dataset the
// sweep never reached.
func TestFacts_APartialSweepIsDiscardedRatherThanServed(t *testing.T) {
	calls := 0
	c := NewCollector(mountTable, func(_ context.Context, path string) ([]Attachment, error) {
		calls++
		if path == "/mnt/pool2/media" {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Backups"), nil
	}, testLog())

	if facts, ok := c.Facts(); ok {
		t.Errorf("facts = %+v, ok = true, want no answer at all from an abandoned sweep", facts)
	}
	if calls == 0 {
		t.Error("the sweep never ran")
	}
}

// …and it must not be cached, or a transient failure costs ten minutes.
func TestFacts_AnAbandonedSweepIsNotCached(t *testing.T) {
	fail := true
	c := NewCollector(mountTable, func(context.Context, string) ([]Attachment, error) {
		if fail {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Media"), nil
	}, testLog())

	c.Facts()
	fail = false
	if facts, ok := c.Facts(); !ok || len(facts) == 0 {
		t.Error("the next collection must re-sweep rather than serve the failure")
	}
}

// A middlewared restart is normal and must not blank the panel.
func TestFacts_KeepsTheLastGoodSweepWhenThePlatformGoesAway(t *testing.T) {
	fail := false
	c := NewCollector(mountTable, func(context.Context, string) ([]Attachment, error) {
		if fail {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Media"), nil
	}, testLog())
	c.ttl = 0 // re-sweep on every call

	if facts, ok := c.Facts(); !ok || len(facts) == 0 {
		t.Fatal("no facts from the good sweep")
	}
	fail = true
	if facts, ok := c.Facts(); !ok || len(facts) == 0 {
		t.Error("a failed sweep must serve the last good answer, not an empty one")
	}
}

func TestFacts_CachesUntilTTLExpires(t *testing.T) {
	calls := 0
	now := time.Now()
	c := NewCollector(mountTable, func(context.Context, string) ([]Attachment, error) {
		calls++
		return smbShare("Media"), nil
	}, testLog())
	c.now = func() time.Time { return now }

	c.Facts()
	c.Facts()
	after := calls
	now = now.Add(DefaultTTL)
	c.Facts()
	if calls <= after {
		t.Error("the TTL expiring must re-sweep")
	}
	if after != len(mountTable()) {
		t.Errorf("swept %d times for %d datasets — the second Facts() should have been cached", after, len(mountTable()))
	}
}

// Dataset discovery not having landed is another way of not being able to
// look, so it is no answer rather than an empty one — core would read the
// latter as "nothing is configured anywhere" and retire every stored row.
func TestFacts_NoMountTableIsNoAnswer(t *testing.T) {
	c := NewCollector(func() map[string]string { return nil }, byPath(nil), testLog())
	if facts, ok := c.Facts(); ok {
		t.Errorf("facts = %+v, ok = true, want no answer without a mount table", facts)
	}
}

func TestFacts_ReturnsACopy(t *testing.T) {
	c := NewCollector(mountTable, byPath(map[string][]Attachment{"/mnt/pool2": smbShare("Media")}), testLog())
	first, _ := c.Facts()
	first[0].Dataset = "clobbered"
	if again, _ := c.Facts(); again[0].Dataset != "pool2" {
		t.Error("a caller mutating the result changed the cache")
	}
}
