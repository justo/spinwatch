//go:build linux && amd64

package ebpf

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"golang.org/x/sys/unix"
)

const returnMaxActive = 256

type returnLink struct {
	io.Closer
	status ReturnProbeStatus
}

func (c *Capture) attachReturn(hook Hook, symbol string, prog *ebpf.Program) (io.Closer, error) {
	status := ReturnProbeStatus{Hook: hook, Symbol: symbol, MaxActive: returnMaxActive}
	l, traceErr := link.Kretprobe(symbol, prog, &link.KprobeOptions{RetprobeMaxActive: returnMaxActive})
	if traceErr == nil {
		status.Mechanism = "tracefs"
		return returnLink{l, status}, nil
	}

	if c.tracefs == nil && c.tracefsErr == nil {
		c.tracefs, c.tracefsErr = openDetachedTraceFS()
	}
	privateErr := c.tracefsErr
	if privateErr == nil {
		var private io.Closer
		private, privateErr = attachTraceReturn(c.tracefs, symbol, prog)
		if privateErr == nil {
			status.Mechanism = "tracefs-detached"
			return returnLink{private, status}, nil
		}
	}

	tuneErr := errors.Join(traceErr, privateErr)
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

func attachTraceReturn(tracefs *os.File, symbol string, prog *ebpf.Program) (io.Closer, error) {
	event := "spinwatch_" + rand.Text() + "/ret"
	if err := writeTraceProbe(tracefs, fmt.Sprintf("r%d:%s %s", returnMaxActive, event, symbol)); err != nil {
		return nil, fmt.Errorf("create return probe %s: %w", symbol, err)
	}
	remove := func() error { return writeTraceProbe(tracefs, "-:"+event) }
	fail := func(err error) (io.Closer, error) {
		return nil, errors.Join(fmt.Errorf("attach return probe %s: %w", symbol, err), remove())
	}
	id, err := traceEventID(tracefs, event)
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
	return traceReturn{link: l, perfFD: fd, remove: remove}, nil
}

type traceReturn struct {
	link   *link.RawLink
	perfFD int
	remove func() error
}

func (r traceReturn) Close() error {
	return errors.Join(r.link.Close(), unix.Close(r.perfFD), r.remove())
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

func traceEventID(tracefs *os.File, event string) (uint64, error) {
	fd, err := unix.Openat(int(tracefs.Fd()), "events/"+event+"/id", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return 0, err
	}
	f := os.NewFile(uintptr(fd), "trace event id")
	defer f.Close()
	value, err := io.ReadAll(f)
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(strings.TrimSpace(string(value)), 10, 64)
}
