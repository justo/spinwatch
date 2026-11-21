package main

import (
	"context"
	"errors"
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/server"
)

// sensor is anything that captures signals in the background until ctx is cancelled.
type sensor interface {
	Name() string
	Run(ctx context.Context) error
}

const (
	sensorBackoffMin = time.Second
	sensorBackoffMax = 5 * time.Minute
	// A run this long counts as healthy, so the next failure starts the backoff over.
	sensorHealthyRun = 5 * time.Minute
)

// sensorSupervisor restarts a sensor that exits with an error. Before #528 one
// epoll or read error stopped capture for good while /health stayed 200.
type sensorSupervisor struct {
	log   *slog.Logger
	sleep func(context.Context, time.Duration) bool
	now   func() time.Time

	mu     sync.Mutex
	failed map[string]*server.SensorStatus
}

func newSensorSupervisor(log *slog.Logger) *sensorSupervisor {
	return &sensorSupervisor{log: log, sleep: sleepCtx, now: time.Now, failed: map[string]*server.SensorStatus{}}
}

func (sv *sensorSupervisor) start(ctx context.Context, sensors ...sensor) {
	for _, s := range sensors {
		go sv.run(ctx, s)
	}
}

func (sv *sensorSupervisor) run(ctx context.Context, s sensor) {
	backoff := sensorBackoffMin
	for {
		started := sv.now()
		// Each attempt gets its own context, so goroutines a failed run started end with it.
		runCtx, cancel := context.WithCancel(ctx)
		sv.setRunning(s.Name(), true)
		err := s.Run(runCtx)
		cancel()
		sv.setRunning(s.Name(), false)
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			err = errors.New("returned before shutdown")
		}
		if sv.now().Sub(started) >= sensorHealthyRun {
			backoff = sensorBackoffMin
		}
		sv.recordFailure(s.Name(), err)
		sv.log.Warn("sensor exited unexpectedly; restarting", "sensor", s.Name(), "err", err, "retry_in", backoff)
		if !sv.sleep(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, sensorBackoffMax)
	}
}

func (sv *sensorSupervisor) recordFailure(name string, err error) {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	st := sv.failed[name]
	if st == nil {
		st = &server.SensorStatus{Name: name}
		sv.failed[name] = st
	}
	st.Failures++
	st.LastError = err.Error()
	st.LastErrorAt = sv.now().Unix()
}

func (sv *sensorSupervisor) setRunning(name string, running bool) {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	if st := sv.failed[name]; st != nil {
		st.Running = running
	}
}

// Failures lists every sensor that has failed since the probe started, by name.
func (sv *sensorSupervisor) Failures() []server.SensorStatus {
	sv.mu.Lock()
	defer sv.mu.Unlock()
	out := make([]server.SensorStatus, 0, len(sv.failed))
	for _, st := range sv.failed {
		out = append(out, *st)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
