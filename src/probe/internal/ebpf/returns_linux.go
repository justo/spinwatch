//go:build linux && amd64

package ebpf

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"golang.org/x/sys/unix"
)

const (
	returnMaxActive = 256
	// removalBudget bounds one retry pass, which runs under the capture lock.
	removalBudget = 250 * time.Millisecond
	// closeRemovalWait outlasts a host command's fork-to-exec window and stays well inside Docker's stop timeout.
	closeRemovalWait = time.Second
)

type returnLink struct {
	io.Closer
	status ReturnProbeStatus
}

func (c *Capture) attachReturn(hook Hook, symbol string, prog *ebpf.Program) (io.Closer, error) {
	status := ReturnProbeStatus{Hook: hook, Symbol: symbol, MaxActive: returnMaxActive}
	// link.Kretprobe can set maxactive too, but it forgets the event's name when removal fails.
	tuneErr := c.openTraceFS()
	if tuneErr == nil {
		var tuned io.Closer
		tuned, tuneErr = c.attachTraceReturn(symbol, prog)
		if tuneErr == nil {
			status.Mechanism = "tracefs-detached"
			return returnLink{tuned, status}, nil
		}
	}

	l, err := link.Kretprobe(symbol, prog, nil)
	if err != nil {
		return nil, errors.Join(tuneErr, err)
	}
	status.Mechanism = "kretprobe-default"
	status.MaxActive = 0
	if cpus, err := ebpf.PossibleCPU(); err == nil {
		status.MaxActive = max(10, 2*cpus)
	}
	c.log.Debug("ebpf return probe uses kernel default", "hook", hook, "maxactive", status.MaxActive, "err", tuneErr)
	return returnLink{l, status}, nil
}

func (c *Capture) openTraceFS() error {
	if c.tracefs == nil && c.tracefsErr == nil {
		c.tracefs, c.tracefsErr = openDetachedTraceFS()
	}
	return c.tracefsErr
}

// A detached mount gives the probe a writable tracefs view even when its /sys is read-only.
// The mount stays off the namespace's directory tree. Trace events themselves are kernel-wide.
func openDetachedTraceFS() (*os.File, error) {
	ctx, err := unix.Fsopen("tracefs", unix.FSOPEN_CLOEXEC)
	if err != nil {
		return nil, fmt.Errorf("open tracefs context: %w", err)
	}
	defer unix.Close(ctx)
	if err := unix.FsconfigCreate(ctx); err != nil {
		return nil, fmt.Errorf("configure tracefs: %w", err)
	}
	fd, err := unix.Fsmount(ctx, unix.FSMOUNT_CLOEXEC, unix.MOUNT_ATTR_NOSUID|unix.MOUNT_ATTR_NODEV|unix.MOUNT_ATTR_NOEXEC)
	if err != nil {
		return nil, fmt.Errorf("create detached tracefs mount: %w", err)
	}
	return os.NewFile(uintptr(fd), "detached tracefs"), nil
}

func (c *Capture) attachTraceReturn(symbol string, prog *ebpf.Program) (io.Closer, error) {
	event := "spinwatch_" + rand.Text() + "/ret"
	if err := writeTraceProbe(c.tracefs, fmt.Sprintf("r%d:%s %s", returnMaxActive, event, symbol)); err != nil {
		return nil, fmt.Errorf("create return probe %s: %w", symbol, err)
	}
	fail := func(err error) (io.Closer, error) {
		c.removeReturnEvent(event)
		return nil, fmt.Errorf("attach return probe %s: %w", symbol, err)
	}
	id, err := traceEventID(c.tracefs, event)
	if err != nil {
		return fail(err)
	}

	// As in cilium's tracefs path, one perf FD registers the program for the trace event
	// on all CPUs. The kretprobe runs the BPF program before selecting perf listeners.
	attr := unix.PerfEventAttr{
		Type: unix.PERF_TYPE_TRACEPOINT, Size: unix.PERF_ATTR_SIZE_VER0,
		Config: id, Sample_type: unix.PERF_SAMPLE_RAW, Sample: 1, Wakeup: 1,
	}
	fd, err := unix.PerfEventOpen(&attr, -1, 0, -1, unix.PERF_FLAG_FD_CLOEXEC)
	if err != nil {
		return fail(err)
	}
	l, err := link.AttachRawLink(link.RawLinkOptions{Target: fd, Program: prog, Attach: ebpf.AttachPerfEvent})
	if err != nil {
		return fail(errors.Join(err, unix.Close(fd)))
	}
	return traceReturn{link: l, perfFD: fd, remove: func() { c.removeReturnEvent(event) }}, nil
}

type traceReturn struct {
	link   io.Closer
	perfFD int
	remove func()
}

func (r traceReturn) Close() error {
	err := errors.Join(r.link.Close(), unix.Close(r.perfFD))
	r.remove()
	return err
}

// removeReturnEvent removes one event this capture created, or keeps its name for a retry. The
// kernel answers EBUSY while any process holds the perf FD, and a host command being started
// holds a copy from fork to exec.
func (c *Capture) removeReturnEvent(event string) {
	err := c.removeEvent(event)
	if err == nil || errors.Is(err, unix.ENOENT) {
		return
	}
	c.log.Debug("ebpf return probe not removed", "event", event, "err", err)
	c.staleEvents, c.staleErr = append(c.staleEvents, event), err
}

func (c *Capture) retryRemovals() {
	start := time.Now()
	for n := len(c.staleEvents); n > 0 && time.Since(start) < removalBudget; n-- {
		event := c.staleEvents[0]
		c.staleEvents = c.staleEvents[1:]
		c.removeReturnEvent(event)
	}
}

// finishRemovals is Close's last attempt; nothing retries after it.
func (c *Capture) finishRemovals() error {
	for start := time.Now(); len(c.staleEvents) > 0 && time.Since(start) < closeRemovalWait; {
		time.Sleep(50 * time.Millisecond)
		c.retryRemovals()
	}
	if len(c.staleEvents) == 0 {
		return nil
	}
	return fmt.Errorf("kernel return probes left registered until reboot (%s): %w", strings.Join(c.staleEvents, ", "), c.staleErr)
}

// returnEvent matches one of attachTraceReturn's events in a kprobe_events listing.
var returnEvent = regexp.MustCompile(`(?m)^r\d*:(spinwatch_[A-Z2-7]{26}/ret) `)

// removeLeftEvents removes the return events of a probe that was killed before it could. The kernel
// keeps those until reboot. It refuses, with EBUSY, any that another running probe has attached.
func (c *Capture) removeLeftEvents() {
	if err := c.openTraceFS(); err != nil {
		c.log.Debug("ebpf return probes not checked for leftovers", "err", err)
		return
	}
	listing, err := readTraceFile(c.tracefs, "kprobe_events")
	if err != nil {
		c.log.Debug("ebpf return probes not checked for leftovers", "err", err)
		return
	}
	if removed := c.removeListedEvents(listing); removed > 0 {
		c.log.Info("removed kernel return probes left by an earlier probe", "count", removed)
	}
}

func (c *Capture) removeListedEvents(listing []byte) (removed int) {
	for _, match := range returnEvent.FindAllSubmatch(listing, -1) {
		if err := c.removeEvent(string(match[1])); err == nil {
			removed++
		}
	}
	return removed
}

func (c *Capture) cleanupReason() string {
	if len(c.staleEvents) == 0 {
		return ""
	}
	return fmt.Sprintf("Tracing has stopped. Still removing unused kernel probe definitions (%d left): %v", len(c.staleEvents), c.staleErr)
}

func writeTraceProbe(tracefs *os.File, command string) error {
	fd, err := unix.Openat(int(tracefs.Fd()), "kprobe_events", unix.O_WRONLY|unix.O_APPEND|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(fd), "kprobe_events")
	_, err = fmt.Fprintln(f, command)
	return errors.Join(err, f.Close())
}

func readTraceFile(tracefs *os.File, name string) ([]byte, error) {
	fd, err := unix.Openat(int(tracefs.Fd()), name, unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	return io.ReadAll(f)
}

func traceEventID(tracefs *os.File, event string) (uint64, error) {
	value, err := readTraceFile(tracefs, "events/"+event+"/id")
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(strings.TrimSpace(string(value)), 10, 64)
}
