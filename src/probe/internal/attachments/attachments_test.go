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

// byPath answers per mountpoint, so a test can give different datasets
// different attachments.
func byPath(answers map[string][]Attachment) FetchFn {
	return func(_ context.Context, path string) ([]Attachment, error) { return answers[path], nil }
}

func TestFacts_ReportsOnlyDatasetsSomethingUses(t *testing.T) {
	c := NewCollector(mountTable, byPath(map[string][]Attachment{"/mnt/pool2/media": smbShare("Media")}), testLog())

	facts := c.Facts()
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

// Core retires stored attachments against what a sweep returns, so half an
// answer would delete the attachments of every dataset the sweep never reached.
func TestFacts_APartialSweepIsDiscardedRatherThanServed(t *testing.T) {
	calls := 0
	c := NewCollector(mountTable, func(_ context.Context, path string) ([]Attachment, error) {
		calls++
		if path == "/mnt/pool2/media" {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Backups"), nil
	}, testLog())

	if facts := c.Facts(); len(facts) != 0 {
		t.Errorf("facts = %+v, want none from an abandoned sweep", facts)
	}
	if calls == 0 {
		t.Error("the sweep never ran")
	}
}

// …and an abandoned sweep must not be cached, or a transient failure would cost
// ten minutes of the panel.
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
	if len(c.Facts()) == 0 {
		t.Error("the next collection must re-sweep rather than serve the failure")
	}
}

// A middlewared restart is a normal event; it must not blank a panel that was
// showing configuration a moment ago.
func TestFacts_KeepsTheLastGoodSweepWhenThePlatformGoesAway(t *testing.T) {
	fail := false
	c := NewCollector(mountTable, func(context.Context, string) ([]Attachment, error) {
		if fail {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Media"), nil
	}, testLog())
	c.ttl = 0 // re-sweep on every call

	if len(c.Facts()) == 0 {
		t.Fatal("no facts from the good sweep")
	}
	fail = true
	if len(c.Facts()) == 0 {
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

func TestFacts_NoMountTableYieldsEmptyNotNil(t *testing.T) {
	c := NewCollector(func() map[string]string { return nil }, byPath(nil), testLog())
	if facts := c.Facts(); facts == nil || len(facts) != 0 {
		t.Errorf("facts = %+v, want an empty slice", facts)
	}
}

func TestFacts_ReturnsACopy(t *testing.T) {
	c := NewCollector(mountTable, byPath(map[string][]Attachment{"/mnt/pool2": smbShare("Media")}), testLog())
	first := c.Facts()
	first[0].Dataset = "clobbered"
	if c.Facts()[0].Dataset != "pool2" {
		t.Error("a caller mutating the result changed the cache")
	}
}
