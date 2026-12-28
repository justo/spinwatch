package attachments

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func testLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func alwaysAwake() bool { return true }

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
	c := NewCollector(mountTable, alwaysAwake, byDataset(map[string][]Attachment{"pool2/shared": smbShare("Shared")}), testLog())

	sweep, _ := settle(c)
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

// The sweep runs off the request path; this waits for the one Facts started
// and reads the cache without starting another.
func settle(c *Collector) (Sweep, bool) {
	c.Facts()
	c.inflight.Wait()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cached == nil {
		return Sweep{}, false
	}
	return c.cached.clone(), true
}

// One dataset failing must not cost every other dataset its answer (#401). The
// failed one stays out of Swept, so core keeps its stored rows.
func TestFacts_AFailingDatasetIsLeftOutOfSweptAndTheRestIsServed(t *testing.T) {
	c := NewCollector(mountTable, alwaysAwake, func(_ context.Context, dataset string) ([]Attachment, error) {
		if dataset == "pool2/shared" {
			return nil, errors.New("[ENOENT] PoolDataset pool2/shared does not exist")
		}
		return smbShare("Backups"), nil
	}, testLog())

	sweep, ok := settle(c)
	if !ok {
		t.Fatal("a sweep that read one dataset must be served")
	}
	if len(sweep.Swept) != 1 || sweep.Swept[0] != "pool2" {
		t.Errorf("swept = %v, want only the dataset that answered", sweep.Swept)
	}
	if len(sweep.Datasets) != 1 || sweep.Datasets[0].Dataset != "pool2" {
		t.Errorf("datasets = %+v, want the answering dataset's attachments", sweep.Datasets)
	}
}

// Nothing read is the platform being unavailable; serving it would replace a
// good answer with an empty one.
func TestFacts_ASweepThatReadNothingIsNoAnswer(t *testing.T) {
	c := NewCollector(mountTable, alwaysAwake, func(context.Context, string) ([]Attachment, error) {
		return nil, errors.New("platform unreachable")
	}, testLog())
	if sweep, ok := settle(c); ok {
		t.Errorf("sweep = %+v, ok = true, want no answer when every dataset failed", sweep)
	}
}

// Middleware hides the system dataset and the Apps datasets from
// pool.dataset.query, so asking about them is an ENOENT. Asking anyway is what
// failed every sweep on a pool hosting either (#401).
func TestFacts_InternalDatasetsAreNotAskedAbout(t *testing.T) {
	table := map[string]string{
		"/mnt/pool2":                   "pool2",
		"/mnt/pool2/shared":            "pool2/shared",
		"/var/db/system":               "pool2/.system",
		"/var/db/system/cores":         "pool2/.system/cores",
		"/var/lib/systemd/coredump":    "pool2/.system/cores",
		"/mnt/.ix-apps":                "pool2/ix-apps",
		"/mnt/.ix-apps/app_mounts/foo": "pool2/ix-apps/app_mounts/foo",
	}
	var asked []string
	c := NewCollector(func() map[string]string { return table }, alwaysAwake, func(_ context.Context, dataset string) ([]Attachment, error) {
		asked = append(asked, dataset)
		return nil, nil
	}, testLog())

	sweep, ok := settle(c)
	if !ok {
		t.Fatal("no answer")
	}
	if len(asked) != 2 || len(sweep.Swept) != 2 {
		t.Errorf("asked %v, swept %v; want only pool2 and pool2/shared", asked, sweep.Swept)
	}
}

func TestFacts_ADatasetMountedTwiceIsAskedOnce(t *testing.T) {
	calls := 0
	c := NewCollector(func() map[string]string {
		return map[string]string{"/mnt/pool2/a": "pool2/a", "/mnt/pool2/b": "pool2/a"}
	}, alwaysAwake, func(context.Context, string) ([]Attachment, error) {
		calls++
		return smbShare("Shared"), nil
	}, testLog())

	sweep, _ := settle(c)
	if calls != 1 || len(sweep.Datasets) != 1 || sweep.Datasets[0].Path != "/mnt/pool2/a" {
		t.Errorf("calls = %d, datasets = %+v; want one call and one fact on the first path", calls, sweep.Datasets)
	}
}

// A slow call costs that dataset, not the sweep.
func TestFacts_ASlowCallTimesOutAloneAndTheSweepContinues(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := NewCollector(mountTable, alwaysAwake, func(ctx context.Context, dataset string) ([]Attachment, error) {
			if dataset == "pool2" {
				<-ctx.Done()
				return nil, ctx.Err()
			}
			return smbShare("Shared"), nil
		}, testLog())
		c.callTimeout = 10 * time.Millisecond

		sweep, ok := settle(c)
		if !ok || len(sweep.Swept) != 1 || sweep.Swept[0] != "pool2/shared" {
			t.Errorf("swept = %v, ok = %v; want the dataset after the slow one", sweep.Swept, ok)
		}
	})
}

// Answers after d, or fails when ctx ends first.
func after(d time.Duration, asked *[]string) FetchFn {
	return func(ctx context.Context, dataset string) ([]Attachment, error) {
		*asked = append(*asked, dataset)
		select {
		case <-time.After(d):
			return nil, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// Datasets past the budget are not failures — they were not asked — and the
// next sweep starts with them, so a sweep too long for its budget still covers
// everything over successive runs.
func TestFacts_DatasetsPastTheBudgetGoFirstNextTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var asked []string
		c := NewCollector(mountTable, alwaysAwake, after(60*time.Millisecond, &asked), testLog())
		c.budget = 90 * time.Millisecond
		c.callTimeout = time.Second

		sweep, ok := settle(c)
		if !ok || len(sweep.Swept) != 1 || sweep.Swept[0] != "pool2" {
			t.Fatalf("swept = %v, want the budget to stop the sweep after its first dataset", sweep.Swept)
		}

		time.Sleep(DefaultTTL)
		asked = nil
		sweep, _ = settle(c)
		if len(asked) == 0 || asked[0] != "pool2/shared" || len(sweep.Swept) != 1 || sweep.Swept[0] != "pool2/shared" {
			t.Errorf("asked = %v, swept = %v; want the dataset the last sweep never reached asked first", asked, sweep.Swept)
		}
	})
}

// A failure can hang to callTimeout; asked first, a few of them spend the whole
// budget and nothing is ever read, so the route 503s forever.
func TestFacts_DatasetsThatFailedLastTimeGoLast(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		table := func() map[string]string {
			return map[string]string{"/mnt/pool2/a1": "pool2/a1", "/mnt/pool2/a2": "pool2/a2", "/mnt/pool2/z": "pool2/z"}
		}
		c := NewCollector(table, alwaysAwake, func(ctx context.Context, dataset string) ([]Attachment, error) {
			if dataset == "pool2/z" {
				return nil, nil
			}
			<-ctx.Done()
			return nil, ctx.Err()
		}, testLog())
		c.callTimeout = 100 * time.Millisecond
		c.budget = 150 * time.Millisecond

		if _, ok := settle(c); ok {
			t.Fatal("the first sweep spends its budget on hanging datasets and reads nothing")
		}
		if _, err := c.Facts(); !errors.Is(err, ErrNoSweep) {
			t.Errorf("err = %v, want ErrNoSweep once a sweep has failed", err)
		}

		time.Sleep(retryFloor)
		sweep, ok := settle(c)
		if !ok || len(sweep.Swept) != 1 || sweep.Swept[0] != "pool2/z" {
			t.Errorf("swept = %v, ok = %v; want the healthy dataset read ahead of the one that failed", sweep.Swept, ok)
		}
	})
}

func TestFacts_StampsWhenItSwept(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	c := NewCollector(mountTable, alwaysAwake, byDataset(nil), testLog())
	c.now = func() time.Time { return now }

	settle(c)
	now = now.Add(time.Minute)
	if sweep, err := c.Facts(); err != nil || sweep.SweptAt != 1_700_000_000 {
		t.Errorf("swept_at = %d, err = %v; want when the sweep ran, not when it was served", sweep.SweptAt, err)
	}
}

// No mount table yet is discovery pending, not a failed sweep: core must not
// stamp it as one, and it is retried on the next request without the floor.
func TestFacts_NoMountTableIsPendingWithoutTheFloor(t *testing.T) {
	var table map[string]string
	c := NewCollector(func() map[string]string { return table }, alwaysAwake, byDataset(nil), testLog())

	settle(c)
	if _, err := c.Facts(); !errors.Is(err, ErrPending) {
		t.Errorf("err = %v, want ErrPending", err)
	}
	c.inflight.Wait()
	table = mountTable()
	if _, ok := settle(c); !ok {
		t.Error("a mount table arriving must be swept on the next request")
	}
}

// …and it must not be cached, or a transient failure costs the whole TTL. It
// does cost the retry floor: core asks every tick, so retrying instantly would
// put a full sweep on middlewared per tick for as long as it stays down.
func TestFacts_AnAbandonedSweepIsNotCachedButDoesBackOff(t *testing.T) {
	fail := true
	now := time.Now()
	c := NewCollector(mountTable, alwaysAwake, func(context.Context, string) ([]Attachment, error) {
		if fail {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Shared"), nil
	}, testLog())
	c.now = func() time.Time { return now }

	settle(c)
	fail = false
	if _, ok := settle(c); ok {
		t.Error("a re-sweep inside the retry floor must not run")
	}

	now = now.Add(retryFloor)
	sweep, ok := settle(c)
	if !ok || len(sweep.Datasets) == 0 {
		t.Error("past the retry floor the next collection must re-sweep rather than serve the failure")
	}
	if retryFloor >= DefaultTTL {
		t.Errorf("retryFloor = %s, want well under the %s TTL", retryFloor, DefaultTTL)
	}
}

// The request path never waits on a sweep.
func TestFacts_DoesNotBlockOnASweep(t *testing.T) {
	release := make(chan struct{})
	c := NewCollector(mountTable, alwaysAwake, func(context.Context, string) ([]Attachment, error) {
		<-release
		return nil, nil
	}, testLog())

	if _, err := c.Facts(); !errors.Is(err, ErrPending) {
		t.Errorf("err = %v, want ErrPending while the first sweep runs", err)
	}
	close(release)
	c.inflight.Wait()
	if _, err := c.Facts(); err != nil {
		t.Error("the finished background sweep must be served")
	}
}

func TestReport_WarnsOnChangeAndOtherwiseStaysQuiet(t *testing.T) {
	var buf strings.Builder
	now := time.Now()
	c := NewCollector(mountTable, alwaysAwake, func(_ context.Context, dataset string) ([]Attachment, error) {
		if dataset == "pool2/shared" {
			return nil, errors.New("boom")
		}
		return nil, nil
	}, slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	c.now = func() time.Time { return now }
	c.ttl = 0

	settle(c)
	if !strings.Contains(buf.String(), "level=WARN") || !strings.Contains(buf.String(), "dataset=pool2/shared") {
		t.Fatalf("log = %q, want a Warn naming the dataset", buf.String())
	}
	buf.Reset()
	settle(c)
	if buf.Len() != 0 {
		t.Errorf("log = %q, want an unchanged failure quiet below Warn", buf.String())
	}
	now = now.Add(rewarnEvery)
	settle(c)
	if !strings.Contains(buf.String(), "level=WARN") {
		t.Error("a failure that persists must be re-warned hourly")
	}
	buf.Reset()
	c.fetch = byDataset(nil)
	settle(c)
	if !strings.Contains(buf.String(), "complete again") {
		t.Errorf("log = %q, want recovery reported", buf.String())
	}
}

// A middlewared restart is normal and must not blank the panel.
func TestFacts_KeepsTheLastGoodSweepWhenThePlatformGoesAway(t *testing.T) {
	fail := false
	c := NewCollector(mountTable, alwaysAwake, func(context.Context, string) ([]Attachment, error) {
		if fail {
			return nil, errors.New("platform unreachable")
		}
		return smbShare("Shared"), nil
	}, testLog())
	c.ttl = 0 // re-sweep on every call

	if sweep, ok := settle(c); !ok || len(sweep.Datasets) == 0 {
		t.Fatal("no facts from the good sweep")
	}
	fail = true
	if sweep, ok := settle(c); !ok || len(sweep.Datasets) == 0 {
		t.Error("a failed sweep must serve the last good answer, not an empty one")
	}
}

func TestFacts_CachesUntilTTLExpires(t *testing.T) {
	calls := 0
	now := time.Now()
	c := NewCollector(mountTable, alwaysAwake, func(context.Context, string) ([]Attachment, error) {
		calls++
		return smbShare("Shared"), nil
	}, testLog())
	c.now = func() time.Time { return now }

	settle(c)
	c.Facts()
	c.inflight.Wait()
	after := calls
	now = now.Add(DefaultTTL)
	settle(c)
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
	c := NewCollector(func() map[string]string { return nil }, alwaysAwake, byDataset(nil), testLog())
	if sweep, ok := settle(c); ok {
		t.Errorf("sweep = %+v, ok = true, want no answer without a mount table", sweep)
	}
}

func TestFacts_ReturnsACopy(t *testing.T) {
	c := NewCollector(mountTable, alwaysAwake, byDataset(map[string][]Attachment{"pool2": smbShare("Shared")}), testLog())
	first, _ := settle(c)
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

// drivesFor reports awake for the first n checks, then not.
func drivesFor(n int) func() bool {
	return func() bool { n--; return n >= 0 }
}

func TestHeld_NothingIsAskedWhileADriveMayBeAsleep(t *testing.T) {
	var buf strings.Builder
	calls, awake := 0, false
	c := NewCollector(mountTable, func() bool { return awake }, func(context.Context, string) ([]Attachment, error) {
		calls++
		return nil, nil
	}, slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))

	settle(c)
	if _, err := c.Facts(); !errors.Is(err, ErrWaiting) {
		t.Errorf("err = %v, want ErrWaiting: not a failure, and not merely pending", err)
	}
	c.inflight.Wait()
	if calls != 0 || buf.Len() != 0 {
		t.Errorf("calls = %d, log = %q; want no call and nothing logged", calls, buf.String())
	}

	awake = true
	if sweep, ok := settle(c); !ok || len(sweep.Swept) != 2 {
		t.Errorf("swept = %v, ok = %v; want the sweep on the first request with the drives awake", sweep.Swept, ok)
	}
	if sweep, _ := c.Facts(); sweep.Waiting {
		t.Error("waiting = true after a finished sweep")
	}
}

// The next one asks only for what is left, however long the drives slept.
func TestHeld_ADriveFallingAsleepStopsTheSweepAndTheNextFinishesIt(t *testing.T) {
	var buf strings.Builder
	var asked []string
	now := time.Unix(1_700_000_000, 0)
	c := NewCollector(mountTable, drivesFor(1), func(_ context.Context, dataset string) ([]Attachment, error) {
		asked = append(asked, dataset)
		return smbShare(dataset), nil
	}, slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	c.now = func() time.Time { return now }

	if _, ok := settle(c); ok || len(asked) != 1 {
		t.Fatalf("asked %v, ok = %v; want one call and no answer yet", asked, ok)
	}
	if len(c.lastFailed) != 0 || buf.Len() != 0 {
		t.Errorf("failed = %v, log = %q; want an unread dataset neither failed nor logged", c.lastFailed, buf.String())
	}

	now = now.Add(37 * time.Hour)
	c.awakeFn = alwaysAwake
	sweep, ok := settle(c)
	if !ok || len(asked) != 2 || asked[0] == asked[1] || len(sweep.Datasets) != 2 || len(sweep.Swept) != 2 {
		t.Fatalf("asked %v, sweep = %+v; want each dataset asked once and both served", asked, sweep)
	}
	if sweep.SweptAt != 1_700_000_000 {
		t.Errorf("swept_at = %d, want when its oldest answer was read", sweep.SweptAt)
	}
	// Old because of the drives, not a failure, and refreshed at once.
	if sweep, _ := c.Facts(); !sweep.Waiting {
		t.Error("waiting = false on an answer the drives made old")
	}
	c.inflight.Wait()
	if sweep, _ := c.Facts(); sweep.Waiting || sweep.SweptAt != now.Unix() {
		t.Errorf("sweep = %+v, want a fresh one straight after", sweep)
	}
}

func TestHeld_TheLastSweepIsServedWholeMeanwhile(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	c := NewCollector(mountTable, alwaysAwake, byDataset(map[string][]Attachment{"pool2/shared": smbShare("Shared")}), testLog())
	c.now = func() time.Time { return now }
	settle(c)

	now = now.Add(37 * time.Hour)
	c.awakeFn = drivesFor(1)
	settle(c)
	sweep, err := c.Facts()
	c.inflight.Wait()
	if err != nil || len(sweep.Swept) != 2 || len(sweep.Datasets) != 1 || sweep.SweptAt != 1_700_000_000 || !sweep.Waiting {
		t.Errorf("sweep = %+v, err = %v; want the whole last sweep, its own time, and waiting", sweep, err)
	}
}

func TestHeld_ARealFailureIsNotPassedOffAsWaiting(t *testing.T) {
	failing := func(context.Context, string) ([]Attachment, error) { return nil, errors.New("platform unreachable") }

	first := NewCollector(mountTable, drivesFor(1), failing, testLog())
	settle(first)
	if _, err := first.Facts(); !errors.Is(err, ErrNoSweep) {
		t.Errorf("err = %v, want ErrNoSweep once every call made has failed", err)
	}
	first.inflight.Wait()

	now := time.Now()
	c := NewCollector(mountTable, alwaysAwake, byDataset(nil), testLog())
	c.now = func() time.Time { return now }
	settle(c)
	c.fetch = failing
	now = now.Add(DefaultTTL)
	settle(c)
	c.awakeFn = func() bool { return false }
	now = now.Add(DefaultTTL)
	settle(c)
	if sweep, err := c.Facts(); err != nil || sweep.Waiting {
		t.Errorf("waiting = %v, err = %v; want the failure to stand while the drives sleep", sweep.Waiting, err)
	}
	c.inflight.Wait()
}
