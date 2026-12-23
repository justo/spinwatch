package iocapture

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attribution"
	"github.com/justo/spinwatch/src/probe/internal/ebpf"
	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

var errDrain = errors.New("map read failed")

// attempt is one open: it fails with err, or drains until the drain numbered failAt (0 never fails).
type attempt struct {
	err    error
	failAt int
	edit   func(n int, snap *ebpf.Snapshot)
}

type retryRig struct {
	*Collector
	opened  []time.Time
	kernels []*fakeKernel
}

// newRetryRig runs attempts in order and repeats the last one. Call it inside a synctest bubble.
func newRetryRig(t *testing.T, attempts ...attempt) *retryRig {
	rig := &retryRig{Collector: New(Config{Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational}, true
	}})}
	rig.ExcludePools(nil)
	rig.readMounts = func() ([]mounttable.Mount, error) { return nil, nil }
	rig.open = func(ebpf.Config) (kernelCapture, error) {
		if n := len(rig.kernels); n > 0 && !rig.kernels[n-1].closed {
			t.Error("reopened before the previous capture was closed")
		}
		try := attempts[min(len(rig.opened), len(attempts)-1)]
		rig.opened = append(rig.opened, time.Now())
		if try.err != nil {
			return nil, try.err
		}
		drains := 0
		kernel := &fakeKernel{writerState: ebpf.WriterOff, drain: func() ebpf.Snapshot {
			drains++
			snap := testSnapshot(time.Now())
			if try.edit != nil {
				try.edit(drains, &snap)
			}
			if drains == try.failAt {
				snap.Errors = map[ebpf.Stream]error{ebpf.StreamActivity: errDrain}
			}
			return snap
		}}
		rig.kernels = append(rig.kernels, kernel)
		return kernel, nil
	}
	return rig
}

func (r *retryRig) start(t *testing.T) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.Run(ctx)
	}()
	stop = func() {
		cancel()
		<-done
	}
	t.Cleanup(stop)
	return stop
}

func advance(d time.Duration) {
	time.Sleep(d) // synctest's clock
	synctest.Wait()
}

func baselineGaps(feed Feed) []Gap {
	return slices.DeleteFunc(slices.Clone(feed.Gaps), func(gap Gap) bool { return gap.Stream != "" })
}

func openError(reason string) error {
	return &ebpf.OpenError{Report: ebpf.Report{Verdict: ebpf.VerdictFailed, Reason: reason}}
}

func TestCaptureRecoversWithOneGapAcrossTheOutage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		base := time.Now()
		ms := func(d time.Duration) int64 { return base.Add(d).UnixMilli() }
		proc := ebpf.Process{TGID: 21, StartBoot: 7, Comm: "worker", CgroupID: 9}
		read := func(events uint64) func(int, *ebpf.Snapshot) {
			return func(n int, snap *ebpf.Snapshot) {
				if n > 1 {
					at := snap.At.Add(-500 * time.Millisecond)
					snap.DiskReads = []ebpf.DiskRead{{Process: proc, Pool: "tank", Events: events, First: at, Last: at}}
				}
			}
		}
		rig := newRetryRig(t,
			attempt{failAt: 3, edit: read(1)},
			attempt{err: openError("kprobe busy")},
			attempt{failAt: 1, edit: read(2)},
			attempt{edit: read(3)},
		)
		command := "old job"
		rig.processes.attributor = instanceAttributor{
			read: func(int, uint64, string, uint64, bool, bool) attribution.InstanceMetadata {
				return attribution.InstanceMetadata{CommandLine: command, CommandAt: base, ContainerID: "fictional-id", CgroupVerified: true}
			},
			name: func(string) string { return "app" },
		}
		rig.cfg.Attributor = rig.processes.attributor
		rig.start(t)

		advance(1500 * time.Millisecond)
		before := rig.Drain(0)
		if len(before.Rows) != 1 || before.ThroughMS != ms(998*time.Millisecond) || len(baselineGaps(before)) != 0 {
			t.Fatalf("feed before the failure = %+v", before)
		}

		advance(time.Second)
		command = "new job"
		down := rig.Status()
		if down.State != StateUnavailable || down.SinceMS != ms(2*time.Second) || down.Generation != "" ||
			!strings.Contains(down.Reason, errDrain.Error()) || !strings.HasSuffix(down.Reason, "; retrying") {
			t.Fatalf("status after the failure = %+v", down)
		}
		during := rig.Drain(before.NextSeq)
		if during.CursorReset || during.NextSeq < before.NextSeq || len(during.Rows) != 0 || during.ThroughMS != before.ThroughMS {
			t.Fatalf("feed while down = %+v", during)
		}
		if gaps := baselineGaps(during); !slices.Equal(gaps, []Gap{{FromMS: ms(999 * time.Millisecond), ToMS: ms(2 * time.Second)}}) {
			t.Fatalf("gaps while down = %v", gaps)
		}

		advance(5 * time.Second)
		if got := rig.Status(); got.State != StateUnavailable || got.SinceMS != down.SinceMS || got.Reason != "kprobe busy; retrying" {
			t.Fatalf("status after a failed reopen = %+v", got)
		}
		advance(10 * time.Second)
		if got := rig.Status(); got.State != StateUnavailable || got.SinceMS != down.SinceMS {
			t.Fatalf("status after a reopened capture failed its first drain = %+v", got)
		}

		// Failure at 2 s, then waits of 5, 10 and 20 s.
		const back = 37 * time.Second
		advance(back + 1500*time.Millisecond - time.Since(base))
		up := rig.Status()
		after := rig.Drain(during.NextSeq)
		if up.State != StateActive || up.Reason != "" || up.SinceMS != ms(back) || up.Generation != before.Generation {
			t.Fatalf("status after recovery = %+v", up)
		}
		if after.CursorReset || after.Generation != before.Generation || after.NextSeq <= during.NextSeq || after.Dropped != 0 ||
			after.FromMS != before.FromMS || after.ThroughMS != ms(back+998*time.Millisecond) {
			t.Fatalf("feed after recovery = %+v", after)
		}
		if gaps := baselineGaps(after); !slices.Equal(gaps, []Gap{{FromMS: ms(999 * time.Millisecond), ToMS: ms(back)}}) {
			t.Fatalf("gaps after recovery = %v", gaps)
		}
		rows := rig.Query(0, ms(time.Hour)).Rows
		if len(rows) != 2 || !reflect.DeepEqual(rows[1:], after.Rows) || rows[0].Count != 1 || rows[1].Count != 3 {
			t.Fatalf("rows across the outage = %+v", rows)
		}
		if rows[0].Proc.Cmdline != "old job" || rows[1].Proc.Cmdline != "new job" {
			t.Fatalf("commands = %q, %q, want each capture's own", rows[0].Proc.Cmdline, rows[1].Proc.Cmdline)
		}
	})
}

func TestCaptureBacksOffWhileFailureLasts(t *testing.T) {
	seconds := func(waits ...int) []time.Duration {
		out := make([]time.Duration, len(waits))
		for i, wait := range waits {
			out[i] = time.Duration(wait) * time.Second
		}
		return out
	}
	// Drain n runs n-1 seconds after its attach.
	for _, tt := range []struct {
		name     string
		attempts []attempt
		want     []time.Duration // between attaches
	}{
		{"reopen keeps failing", []attempt{{failAt: 1}, {err: openError("kprobe busy")}}, seconds(5, 10, 20, 40, 80, 160, 300, 300, 300)},
		{"reopened capture keeps failing", []attempt{{failAt: 1}}, seconds(5, 10, 20, 40, 80, 160, 300, 300, 300)},
		{"short recovery keeps the backoff", []attempt{{failAt: 1}, {failAt: 1}, {failAt: 300}, {failAt: 1}}, seconds(5, 10, 299+20, 40)},
		{"sustained recovery resets it", []attempt{{failAt: 1}, {failAt: 1}, {failAt: 302}, {failAt: 1}}, seconds(5, 10, 301+5, 10)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				rig := newRetryRig(t, tt.attempts...)
				rig.start(t)
				synctest.Wait()
				for i, want := range tt.want {
					advance(want)
					if len(rig.opened) != i+2 {
						t.Fatalf("%d attaches %s after attach %d", len(rig.opened), want, i+1)
					}
					if got := rig.opened[i+1].Sub(rig.opened[i]); got != want {
						t.Fatalf("wait %d = %s, want %s", i+1, got, want)
					}
					if status := rig.Status(); tt.attempts[min(i+1, len(tt.attempts)-1)].failAt <= 1 && status.State != StateUnavailable {
						t.Fatalf("status after attach %d = %+v", i+2, status)
					}
				}
			})
		})
	}
}

func TestStartupFailureAfterAttachIsRetried(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		rig := newRetryRig(t, attempt{})
		reads := 0
		rig.readMounts = func() ([]mounttable.Mount, error) {
			if reads++; reads == 1 {
				return nil, errors.New("mountinfo unreadable")
			}
			return nil, nil
		}
		rig.start(t)
		synctest.Wait()
		if got := rig.Status(); got.State != StateUnavailable || !strings.Contains(got.Reason, "mountinfo unreadable") {
			t.Fatalf("status after the first read failed = %+v", got)
		}
		advance(retryMin + 1500*time.Millisecond)
		feed := rig.Drain(0)
		if rig.Status().State != StateActive || feed.FromMS != rig.opened[1].UnixMilli()+1 || len(baselineGaps(feed)) != 0 {
			t.Fatalf("status = %+v, feed = %+v, want coverage from the reattach and no loss before it", rig.Status(), feed)
		}
	})
}

func TestPermanentIncompatibilityIsNotRetried(t *testing.T) {
	unconfirmed := func(_ int, snap *ebpf.Snapshot) {
		snap.HookCalls = map[ebpf.Hook]uint64{ebpf.HookRead: 1}
		snap.DevSample = ebpf.Dev{Minor: 99}
	}
	for _, tt := range []struct {
		name    string
		attempt attempt
		reason  string
	}{
		{"attach refused", attempt{err: openError("attach failed")}, "attach failed"},
		{"device check failed", attempt{edit: unconfirmed}, "ebpf: ZPL hooks never read the device of a mounted ZFS dataset"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				rig := newRetryRig(t, tt.attempt)
				rig.readMounts = func() ([]mounttable.Mount, error) {
					return []mounttable.Mount{{FSType: "zfs", Device: "0:19", Source: "tank/media"}}, nil
				}
				rig.start(t)
				advance(time.Hour)
				if got := rig.Status(); len(rig.opened) != 1 || got.State != StateUnavailable || got.Reason != tt.reason {
					t.Fatalf("after an hour: %d attaches, status %+v", len(rig.opened), got)
				}
			})
		})
	}
}

func TestReattachAppliesTheCurrentEnhancedTracingChoice(t *testing.T) {
	for _, tt := range []struct {
		name           string
		before, during bool
		want           []bool
	}{
		{"on stays on", true, true, []bool{true}},
		{"off stays off", false, false, nil},
		{"turned off while down", true, false, nil},
		{"turned on while down", false, true, []bool{true}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				rig := newRetryRig(t, attempt{failAt: 3}, attempt{})
				open, toggles := rig.open, map[int][]bool{}
				rig.open = func(cfg ebpf.Config) (kernelCapture, error) {
					if cfg.TxgWriters {
						t.Error("writer tracing requested at open")
					}
					capture, err := open(cfg)
					n, kernel := len(rig.opened), rig.kernels[len(rig.kernels)-1]
					kernel.setWriters = func(on bool) {
						toggles[n] = append(toggles[n], on)
						kernel.writerState = map[bool]ebpf.WriterState{true: ebpf.WriterOn, false: ebpf.WriterOff}[on]
					}
					return capture, err
				}
				rig.SetEnhancedTracing(tt.before)
				rig.start(t)
				advance(3 * time.Second)
				rig.SetEnhancedTracing(tt.during)
				advance(6 * time.Second)

				state := map[bool]ebpf.WriterState{true: ebpf.WriterOn, false: ebpf.WriterOff}[tt.during]
				if got := rig.Status(); got.State != StateActive || got.Enhanced.Requested != tt.during || got.Enhanced.State != state {
					t.Fatalf("status after recovery = %+v", got)
				}
				if !slices.Equal(toggles[2], tt.want) {
					t.Fatalf("writer switches on the new capture = %v, want %v", toggles[2], tt.want)
				}
			})
		})
	}
}

func TestShutdownEndsTheRetryWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		rig := newRetryRig(t, attempt{failAt: 1})
		stop := rig.start(t)
		advance(retryMin / 2)
		at := time.Now()
		stop()
		if waited := time.Since(at); waited != 0 || len(rig.opened) != 1 {
			t.Fatalf("shutdown took %s with %d attaches", waited, len(rig.opened))
		}
	})
}

func TestClockSetBackDuringAnOutageStartsANewFeed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var shift time.Duration
		// Round(0) drops the monotonic reading, so the times compare by wall clock.
		wall := func(at time.Time) time.Time { return at.Round(0).Add(shift) }
		stepped := func(_ int, snap *ebpf.Snapshot) {
			snap.At = wall(snap.At)
			for stream, at := range snap.Through {
				snap.Through[stream] = wall(at)
			}
		}
		rig := newRetryRig(t, attempt{failAt: 3, edit: stepped}, attempt{edit: stepped})
		rig.now = func() time.Time { return wall(time.Now()) }
		rig.start(t)
		advance(2500 * time.Millisecond)
		before := rig.Drain(0)
		shift = -time.Hour
		advance(6 * time.Second)

		after, status := rig.Drain(before.NextSeq), rig.Status()
		if !after.CursorReset || after.Generation == before.Generation || after.NextSeq <= before.NextSeq ||
			status.State != StateActive || status.Generation != after.Generation {
			t.Fatalf("status = %+v, feed = %+v", status, after)
		}
		if after.FromMS == 0 || after.ThroughMS >= before.FromMS || len(baselineGaps(after)) != 0 {
			t.Fatalf("new feed keeps the old clock: %+v", after)
		}
	})
}
