// Package containers names the container behind a file access from TrueNAS'
// own app registry (#232). See the row in src/probe/AGENTS.md.
package containers

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attribution"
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
	seedRetry    = time.Minute
	missFloor    = 15 * time.Second
	fetchTimeout = 10 * time.Second

	// A container started outside the Apps system is never listed (#613), but a
	// new app can do I/O before it is, so the wait starts after quickChecks.
	quickChecks = 4
	minWait     = time.Minute
	maxWait     = 24 * time.Hour
	maxMissing  = 256
)

type missing struct {
	sinceFetch uint64 // Resolver.fetches when first missed
	lastMiss   time.Time
	checks     int // successful fetches that did not list it
	wait       time.Duration
	retryAt    time.Time
}

// Resolver answers from a snapshot and never calls out: Resolve runs on the
// capture path, which a slow middlewared must not delay.
type Resolver struct {
	fetch     FetchFn
	seedRetry time.Duration
	now       func() time.Time
	log       *slog.Logger
	kick      chan struct{}

	mu       sync.Mutex // never held across fetch
	byID     map[string]Container
	missing  map[string]*missing
	fetches  uint64 // started, not finished
	lastKick time.Time
}

func NewResolver(fetch FetchFn, log *slog.Logger) *Resolver {
	return &Resolver{
		fetch:     fetch,
		seedRetry: seedRetry,
		now:       time.Now,
		log:       log,
		kick:      make(chan struct{}, 1),
		missing:   make(map[string]*missing),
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
	r.mu.Lock()
	r.fetches++
	r.mu.Unlock()
	list, err := r.fetch(ctx)
	if err != nil {
		r.log.Debug("app.query unavailable; container names held at the last snapshot", "err", err)
		return false
	}
	byID := make(map[string]Container, len(list))
	for _, c := range list {
		byID[c.ID] = c
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.byID = byID
	r.updateMissing()
	return true
}

func (r *Resolver) updateMissing() {
	now := r.now()
	for id, m := range r.missing {
		if _, listed := r.byID[id]; listed {
			delete(r.missing, id)
			continue
		}
		// First missed while this fetch ran, so its answer may predate the container.
		if m.sinceFetch == r.fetches {
			continue
		}
		m.checks++
		if m.checks >= quickChecks {
			m.wait = min(max(m.wait*2, minWait), maxWait)
			m.retryAt = now.Add(m.wait)
		}
	}
}

// Name carries the app name, since app.query has no Docker container name; it
// is what core falls back to when the process name says nothing.
func (r *Resolver) Resolve(id string) attribution.ContainerInfo {
	if id == "" {
		return attribution.ContainerInfo{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	c, found := r.byID[id]
	if !found {
		r.recordMiss(id)
		return attribution.ContainerInfo{}
	}
	return attribution.ContainerInfo{Name: c.App, Image: c.Image, Project: c.App, Service: c.Service}
}

func (r *Resolver) recordMiss(id string) {
	now := r.now()
	m := r.missing[id]
	if m == nil {
		if len(r.missing) >= maxMissing {
			r.forgetStalest()
		}
		m = &missing{sinceFetch: r.fetches}
		r.missing[id] = m
	}
	m.lastMiss = now
	if now.Before(m.retryAt) || now.Sub(r.lastKick) < missFloor {
		return
	}
	r.lastKick = now
	select {
	case r.kick <- struct{}{}:
	default:
	}
}

// A running container keeps missing, so the stalest id is one that has gone.
func (r *Resolver) forgetStalest() {
	var stalest string
	for id, m := range r.missing {
		if stalest == "" || m.lastMiss.Before(r.missing[stalest].lastMiss) {
			stalest = id
		}
	}
	delete(r.missing, stalest)
}
