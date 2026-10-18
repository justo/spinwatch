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
		"/mnt/pool2":        "pool2",
		"/mnt/pool2/shared": "pool2/shared",
	}
}

func smbShare(names ...string) []Attachment {
	return []Attachment{{Type: "SMB Share", Service: "cifs", Names: names}}
}

// Keyed by dataset name, which is what middleware resolves — a mountpoint is
// an ENOENT there (#235).
func byDataset(answers map[string][]Attachment) FetchFn {
	return func(_ context.Context, dataset string) ([]Attachment, error) { return answers[dataset], nil }
}

func TestFacts_ReportsOnlyDatasetsSomethingUses(t *testing.T) {
	c := NewCollector(mountTable, byDataset(map[string][]Attachment{"pool2/shared": smbShare("Shared")}), testLog())

	sweep, _ := c.Facts()
	if len(sweep.Datasets) != 1 {
		t.Fatalf("datasets = %+v, want only the dataset with an attachment", sweep.Datasets)
	}
	if sweep.Datasets[0].Dataset != "pool2/shared" || sweep.Datasets[0].Path != "/mnt/pool2/shared" {
		t.Errorf("fact = %+v, want the dataset and the mountpoint it was matched on", sweep.Datasets[0])
	}
	if sweep.Datasets[0].Attachments[0].Names[0] != "Shared" {
		t.Errorf("attachments = %+v, want the operator's own name", sweep.Datasets[0].Attachments)
	}
	// Coverage, not findings: core retires by absence and must be able to tell a
	// dataset with nothing configured from one the sweep never reached.
	if len(sweep.Swept) != len(mountTable()) {
		t.Errorf("swept = %v, want every dataset the sweep looked at", sweep.Swept)
	}
}

// Core retires by absence, so half an answer would delete every dataset the
// sweep never reached.
func TestFacts_APartialSweepIsDiscardedRatherThanServed(t *testing.T) {
	calls := 0
	c := NewCollector(mountTable, func(_ context.Context, dataset string) ([]Attachment, error) {
		calls++
		if dataset == "pool2/shared" {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Backups"), nil
	}, testLog())

	if sweep, ok := c.Facts(); ok {
		t.Errorf("sweep = %+v, ok = true, want no answer at all from an abandoned sweep", sweep)
	}
	if calls == 0 {
		t.Error("the sweep never ran")
	}
}

// …and it must not be cached, or a transient failure costs the whole TTL. It
// does cost the retry floor: a sweep too slow to ever finish fails identically
// every time, and core asks every tick, so retrying instantly would pin
// middlewared under a full-length sweep forever.
func TestFacts_AnAbandonedSweepIsNotCachedButDoesBackOff(t *testing.T) {
	fail := true
	now := time.Now()
	c := NewCollector(mountTable, func(context.Context, string) ([]Attachment, error) {
		if fail {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Shared"), nil
	}, testLog())
	c.now = func() time.Time { return now }

	c.Facts()
	fail = false
	if _, ok := c.Facts(); ok {
		t.Error("a re-sweep inside the retry floor must not run")
	}

	now = now.Add(retryFloor)
	sweep, ok := c.Facts()
	if !ok || len(sweep.Datasets) == 0 {
		t.Error("past the retry floor the next collection must re-sweep rather than serve the failure")
	}
	if retryFloor >= DefaultTTL {
		t.Errorf("retryFloor = %s, want well under the %s TTL", retryFloor, DefaultTTL)
	}
}

// A middlewared restart is normal and must not blank the panel.
func TestFacts_KeepsTheLastGoodSweepWhenThePlatformGoesAway(t *testing.T) {
	fail := false
	c := NewCollector(mountTable, func(context.Context, string) ([]Attachment, error) {
		if fail {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Shared"), nil
	}, testLog())
	c.ttl = 0 // re-sweep on every call

	if sweep, ok := c.Facts(); !ok || len(sweep.Datasets) == 0 {
		t.Fatal("no facts from the good sweep")
	}
	fail = true
	if sweep, ok := c.Facts(); !ok || len(sweep.Datasets) == 0 {
		t.Error("a failed sweep must serve the last good answer, not an empty one")
	}
}

func TestFacts_CachesUntilTTLExpires(t *testing.T) {
	calls := 0
	now := time.Now()
	c := NewCollector(mountTable, func(context.Context, string) ([]Attachment, error) {
		calls++
		return smbShare("Shared"), nil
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
	c := NewCollector(func() map[string]string { return nil }, byDataset(nil), testLog())
	if sweep, ok := c.Facts(); ok {
		t.Errorf("sweep = %+v, ok = true, want no answer without a mount table", sweep)
	}
}

func TestFacts_ReturnsACopy(t *testing.T) {
	c := NewCollector(mountTable, byDataset(map[string][]Attachment{"pool2": smbShare("Shared")}), testLog())
	first, _ := c.Facts()
	first.Datasets[0].Dataset = "clobbered"
	first.Datasets[0].Attachments[0].Names[0] = "clobbered"
	first.Swept[0] = "clobbered"

	again, _ := c.Facts()
	if again.Datasets[0].Dataset != "pool2" || again.Swept[0] == "clobbered" {
		t.Error("a caller mutating the result changed the cache")
	}
	if again.Datasets[0].Attachments[0].Names[0] != "Shared" {
		t.Error("the nested attachment slice still aliases the cache")
	}
}
