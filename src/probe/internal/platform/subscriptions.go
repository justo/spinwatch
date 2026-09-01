package platform

import (
	"context"
	"fmt"
	"slices"

	truenas "github.com/truenas/api-client-go"
)

type subscription struct {
	name string
	seed func(context.Context) error
	cb   truenas.EventCallback
	// gen is the connection generation this was last activated on, so a
	// concurrent Subscribe and reconnect cannot both activate it and double
	// every callback.
	gen uint64
}

// Subscribe re-establishes on every reconnect. seed runs before each subscribe
// and may be nil; it exists because core.get_jobs does not replay jobs already
// running, so re-subscribing alone loses everything that spanned the gap.
func (s *Supervisor) Subscribe(ctx context.Context, name string, seed func(context.Context) error, cb truenas.EventCallback) error {
	if !Allowed(name) {
		return fmt.Errorf("%w: %s", ErrNotAllowed, name)
	}
	sub := &subscription{name: name, seed: seed, cb: cb}
	s.mu.Lock()
	s.subs = append(s.subs, sub)
	conn := s.conn
	s.mu.Unlock()
	if conn == nil {
		return nil // activated by the next connect
	}
	return s.activate(ctx, conn, sub)
}

func (s *Supervisor) activateSubscriptions(ctx context.Context) {
	s.mu.Lock()
	conn := s.conn
	subs := slices.Clone(s.subs)
	s.mu.Unlock()
	if conn == nil {
		return
	}
	for _, sub := range subs {
		if err := s.activate(ctx, conn, sub); err != nil && ctx.Err() == nil {
			s.log.Warn("platform: subscription not restored", "collection", sub.name, "err", err)
		}
	}
}

// activate subscribes before seeding. An event arriving between the two is a
// duplicate the consumer drops by id; one arriving between a seed and a later
// subscribe is lost outright, which is the gap seed exists to close.
func (s *Supervisor) activate(ctx context.Context, conn Conn, sub *subscription) error {
	if !s.claim(sub) {
		return nil
	}
	if _, err := conn.Subscribe(sub.name, sub.cb, nil); err != nil {
		s.release(sub)
		return classify("subscribe "+sub.name, err)
	}
	if sub.seed != nil {
		if err := sub.seed(ctx); err != nil {
			return fmt.Errorf("seed %s: %w", sub.name, err)
		}
	}
	return nil
}

// claim reserves sub for the current connection, so Subscribe and a reconnect
// racing each other activate it exactly once.
func (s *Supervisor) claim(sub *subscription) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil || sub.gen == s.gen {
		return false
	}
	sub.gen = s.gen
	return true
}

// release undoes a claim whose subscribe failed, so the next connect retries it.
func (s *Supervisor) release(sub *subscription) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sub.gen = 0
}
