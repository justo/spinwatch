package zfs

import (
	"context"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// Zevent is one record from `zpool events -v`, reduced to the fields the
// follower acts on.
type Zevent struct {
	Class        string
	Pool         string
	ResilverType string
	HistoryName  string
	HistoryDS    string
	EID          uint64
	At           time.Time
}

// zeventParser assembles events from `zpool events -v` lines. An event ends at
// its blank line, not at the next header, so a follower blocked on the ring
// still emits the newest event.
type zeventParser struct {
	current     *Zevent
	indent      string
	emit        func(Zevent)
	dropped     func(lost int)
	lastEID     uint64
	seenEvent   bool
	dropPending bool
}

// N counts lost cursors (1 in every capture) plus ereports rate-limited before
// they got an eid (fm.c), so ring loss is the eid gap to the next event instead.
const droppedPrefix = "dropped "

func (p *zeventParser) line(line string) {
	switch {
	case line == "":
		p.flush()
	case line[0] == ' ' || line[0] == '\t':
		if p.current == nil {
			return
		}
		// An event's own keys share its first detail line's indent; a deeper
		// line belongs to an embedded nvlist and must not overwrite them.
		body := strings.TrimLeft(line, " \t")
		indent := line[:len(line)-len(body)]
		if p.indent == "" {
			p.indent = indent
		}
		if indent == p.indent {
			p.detail(strings.TrimSpace(body))
		}
	case strings.HasPrefix(line, "TIME "):
	case strings.HasPrefix(line, droppedPrefix):
		p.flush()
		p.dropPending = true
	default:
		p.flush()
		// The header's timestamp is host-local time with no zone; the `time`
		// detail line is the epoch, so the header contributes only the class.
		fields := strings.Fields(line)
		p.current = &Zevent{Class: fields[len(fields)-1]}
		p.indent = ""
	}
}

func (p *zeventParser) detail(kv string) {
	key, value, found := strings.Cut(kv, " = ")
	if !found {
		return
	}
	value = strings.TrimSpace(value)
	switch key {
	case "pool":
		p.current.Pool = strings.Trim(value, `"`)
	case "resilver_type":
		p.current.ResilverType = strings.Trim(value, `"`)
	case "history_internal_name":
		p.current.HistoryName = strings.Trim(value, `"`)
	case "history_dsname":
		p.current.HistoryDS = strings.Trim(value, `"`)
	case "eid":
		p.current.EID, _ = strconv.ParseUint(strings.TrimPrefix(value, "0x"), 16, 64)
	case "time":
		parts := strings.Fields(value)
		if len(parts) != 2 {
			return
		}
		sec, errSec := strconv.ParseInt(strings.TrimPrefix(parts[0], "0x"), 16, 64)
		nsec, errNsec := strconv.ParseInt(strings.TrimPrefix(parts[1], "0x"), 16, 64)
		if errSec == nil && errNsec == nil {
			p.current.At = time.Unix(sec, nsec)
		}
	}
}

func (p *zeventParser) flush() {
	if p.current == nil {
		return
	}
	if p.dropPending && p.dropped != nil {
		// A fresh cursor cannot be drained, so a drop before the run's first event
		// is rate-limiting alone. -1: an eid too unreadable to measure from.
		lost := 0
		if p.seenEvent {
			lost = -1
			if p.lastEID > 0 && p.current.EID > p.lastEID {
				lost = int(p.current.EID - p.lastEID - 1)
			}
		}
		p.dropped(lost)
	}
	p.dropPending = false
	p.seenEvent = true
	p.lastEID = p.current.EID
	if p.emit != nil {
		p.emit(*p.current)
	}
	p.current = nil
}

// Every class here is captured on zfs 2.3.9 and 2.4.4 (events-v-*.txt). A resilver
// has no abort class: a cancelled rebuild posts resilver_finish (#335).
var zeventKinds = map[string]Kind{
	"sysevent.fs.zfs.scrub_start":     Scrub,
	"sysevent.fs.zfs.scrub_finish":    Scrub,
	"sysevent.fs.zfs.scrub_abort":     Scrub,
	"sysevent.fs.zfs.scrub_resume":    Scrub,
	"sysevent.fs.zfs.scrub_paused":    Scrub,
	"sysevent.fs.zfs.resilver_start":  Resilver,
	"sysevent.fs.zfs.resilver_finish": Resilver,
	"sysevent.fs.zfs.trim_start":      Trim,
	"sysevent.fs.zfs.trim_finish":     Trim,
	"sysevent.fs.zfs.trim_cancel":     Trim,
	"sysevent.fs.zfs.trim_suspend":    Trim,
	"sysevent.fs.zfs.trim_resume":     Trim,
}

// Initialize and raidz expansion post no sysevent class of their own on 2.3;
// the pool history is their only trace (events-v-initialize.txt, -raidz-expand.txt).
var historyKinds = map[string]Kind{
	"initialize":                     Initialize,
	"raidz vdev expansion started":   Expand,
	"raidz vdev expansion completed": Expand,
}

func zeventKind(event Zevent) (Kind, bool) {
	if event.Class == "sysevent.fs.zfs.history_event" {
		kind, ok := historyKinds[event.HistoryName]
		return kind, ok
	}
	kind, ok := zeventKinds[event.Class]
	if ok && kind == Resilver && event.ResilverType == "sequential" {
		return Rebuild, true
	}
	return kind, ok
}

type followFn func(ctx context.Context, onLine func(string)) error

// Vars, not consts, so tests can shorten them. A run lasting followHealthyRun
// resets the backoff rather than inheriting a crash loop's delay.
var (
	followBackoffMin = 5 * time.Second
	followBackoffMax = 5 * time.Minute
	followHealthyRun = time.Minute
	poolsWaitPoll    = time.Second
)

// ZeventSensor records each scan transition into the poller's ActivityStore at
// the kernel's own timestamp. It complements the poller rather than replacing
// it: the poller says what is running, the stream when it started and stopped (#227).
type ZeventSensor struct {
	store    *ActivityStore
	poolsFn  func() []string
	followFn followFn
	log      *slog.Logger
	snaps    *SnapshotStore
	lastEID  uint64
	lastAt   time.Time

	onStateChange func(pool string)
}

func NewZeventSensor(store *ActivityStore, poolsFn func() []string, log *slog.Logger) *ZeventSensor {
	return &ZeventSensor{store: store, poolsFn: poolsFn, followFn: hostcmd.ZpoolEventsFollow, log: log}
}

func (s *ZeventSensor) Name() string { return "zevents" }

// Run follows the stream until ctx is cancelled, restarting zpool with
// exponential backoff whenever it exits.
func (s *ZeventSensor) Run(ctx context.Context) error {
	// Discovery lands asynchronously; replaying the ring before it names a pool
	// would mark every replayed eid seen and drop it for good.
	for len(s.poolsFn()) == 0 {
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(poolsWaitPoll):
		}
	}
	backoff := followBackoffMin
	for {
		started := time.Now()
		parser := &zeventParser{emit: s.record, dropped: s.droppedEvents}
		err := s.followFn(ctx, parser.line)
		if ctx.Err() != nil {
			return nil
		}
		if time.Since(started) >= followHealthyRun {
			backoff = followBackoffMin
		}
		s.log.Warn("zpool events follower exited — restarting; scan start/finish times fall back to zpool status sampling meanwhile",
			"err", err, "retry_in", backoff)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, followBackoffMax)
	}
}

func (s *ZeventSensor) record(event Zevent) {
	// A restarted follower replays the whole ring. eid alone would also skip a
	// fresh ring after a module reload, so time has to be behind as well.
	if event.EID <= s.lastEID && !event.At.After(s.lastAt) {
		return
	}
	// eid order is insertion order, not creation order, so time can step back.
	s.lastEID = event.EID
	if event.At.After(s.lastAt) {
		s.lastAt = event.At
	}
	s.observeSnapshot(event)
	if event.Class == stateChangeClass && s.onStateChange != nil {
		s.onStateChange(event.Pool)
	}

	kind, ok := zeventKind(event)
	if !ok || event.At.IsZero() || !slices.Contains(s.poolsFn(), event.Pool) {
		return
	}
	s.store.Add(Activity{Pool: event.Pool, Kind: kind, At: event.At})
	s.log.Debug("zfs activity from zevent", "pool", event.Pool, "kind", kind, "class", event.Class)
}

func (s *ZeventSensor) droppedEvents(lost int) {
	if lost == 0 {
		s.log.Debug("zpool events reported drops the follower did not miss: rate-limited ereports or a cursor already past its event")
		return
	}
	s.log.Warn("zpool events follower fell behind the kernel ring — events lost",
		"lost", lost, "hint", "zfs_zevent_len_max bounds the ring; -1 means the count is unknown (#227)")
}
