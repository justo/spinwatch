// Package containers names the container behind a file access from TrueNAS'
// own app registry (#232). See the row in src/probe/AGENTS.md.
package containers

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
)

// Mirrors platform.AppContainer so this package tests with no transport.
type Container struct {
	ID      string
	App     string
	Service string
	Image   string
}

type FetchFn func(ctx context.Context) ([]Container, error)

const (
	// Only until the first snapshot lands; after that, misses drive refreshes.
	seedRetry = time.Minute
	// A container hand-started outside the Apps system misses on every access,
	// so a miss may ask for a refresh but cannot be allowed to drive them.
	missFloor    = 15 * time.Second
	fetchTimeout = 10 * time.Second
)

// Resolver answers from a snapshot and never calls out: Resolve runs on the
// capture path, which a slow middlewared must not delay.
type Resolver struct {
	fetch     FetchFn
	seedRetry time.Duration
	now       func() time.Time
	log       *slog.Logger
	kick      chan struct{}

	mu       sync.RWMutex
	byID     map[string]Container
	lastKick time.Time
}

func NewResolver(fetch FetchFn, log *slog.Logger) *Resolver {
	return &Resolver{
		fetch:     fetch,
		seedRetry: seedRetry,
		now:       time.Now,
		log:       log,
		kick:      make(chan struct{}, 1),
	}
}

func (r *Resolver) Name() string { return "containers" }

// No periodic refresh: app.query reads metadata off the apps pool, so a timer
// could wake it. A miss means a container is already doing I/O.
func (r *Resolver) Run(ctx context.Context) error {
	seeded := false
	for {
		if r.refresh(ctx) {
			seeded = true
		}
		var retry <-chan time.Time
		if !seeded {
			retry = time.After(r.seedRetry)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-retry:
		case <-r.kick:
		}
	}
}

// A failed refresh keeps the last snapshot: middlewared restarts on every
// system update, and the containers it named are still running through it.
func (r *Resolver) refresh(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, fetchTimeout)
	defer cancel()
	list, err := r.fetch(ctx)
	if err != nil {
		r.log.Debug("app.query unavailable — container names held at the last snapshot", "err", err)
		return false
	}
	byID := make(map[string]Container, len(list))
	for _, c := range list {
		byID[c.ID] = c
	}
	r.mu.Lock()
	r.byID = byID
	r.mu.Unlock()
	return true
}

// Name carries the app name, since app.query has no Docker container name; it
// is what core falls back to when the process name says nothing.
func (r *Resolver) Resolve(id string) attribution.ContainerInfo {
	if id == "" {
		return attribution.ContainerInfo{}
	}
	r.mu.RLock()
	c, found := r.byID[id]
	r.mu.RUnlock()
	if !found {
		r.requestRefresh()
		return attribution.ContainerInfo{}
	}
	return attribution.ContainerInfo{Name: c.App, Image: c.Image, Project: c.App, Service: c.Service}
}

func (r *Resolver) requestRefresh() {
	r.mu.Lock()
	now := r.now()
	due := now.Sub(r.lastKick) >= missFloor
	if due {
		r.lastKick = now
	}
	r.mu.Unlock()
	if !due {
		return
	}
	select {
	case r.kick <- struct{}{}:
	default:
	}
}
