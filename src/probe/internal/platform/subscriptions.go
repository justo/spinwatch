package platform

import (
	"context"
	"errors"
	"fmt"
	"slices"

	truenas "github.com/truenas/api-client-go"
)

type subscription struct {
	name string
	seed func(context.Context) error
	cb   truenas.EventCallback
	// gen is the connection generation this was claimed for, so a concurrent
	// Subscribe and reconnect cannot both activate it and double every callback.
	// A claim is not yet a subscription: live is the generation the subscribe
	// actually succeeded on, and only that one may be seeded.
	gen  uint64
	live uint64
	// seeded is the generation the seed last succeeded on; seeding is the one
	// it is running for, so Subscribe and reseed never run it twice at once.
	seeded  uint64
	seeding uint64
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
		err := s.activate(ctx, conn, sub)
		switch {
		case err == nil || ctx.Err() != nil:
		case errors.Is(err, errSeedFailed):
			s.log.Warn("platform: seed failed, retrying on the next ping", "collection", sub.name, "err", err)
		default:
			s.log.Warn("platform: subscription not restored", "collection", sub.name, "err", err)
		}
	}
}

// reseed retries seeds that failed on the current connection. Without it a
// job spanning the gap is served as running for the connection's life (#616).
func (s *Supervisor) reseed(ctx context.Context) {
	s.mu.Lock()
	subs := slices.Clone(s.subs)
	s.mu.Unlock()
	for _, sub := range subs {
		if err := s.runSeed(ctx, sub); err != nil && ctx.Err() == nil {
			s.log.Debug("platform: seed retry failed", "collection", sub.name, "err", err)
		}
	}
}

// activate subscribes before seeding. An event arriving between the two is a
// duplicate the consumer drops by id; one arriving between a seed and a later
// subscribe is lost outright, which is the gap seed exists to close.
func (s *Supervisor) activate(ctx context.Context, conn Conn, sub *subscription) error {
	gen, ok := s.claim(sub, conn)
	if !ok {
		return nil
	}
	if _, err := conn.Subscribe(sub.name, sub.cb, nil); err != nil {
		s.release(sub, gen)
		return classify("subscribe "+sub.name, err)
	}
	s.markLive(sub, gen)
	return s.runSeed(ctx, sub)
}

var errSeedFailed = errors.New("seed failed")

// runSeed seeds sub once per generation it is active on.
func (s *Supervisor) runSeed(ctx context.Context, sub *subscription) error {
	if sub.seed == nil {
		return nil
	}
	s.mu.Lock()
	gen := s.gen
	if s.conn == nil || sub.live != gen || sub.seeded == gen || sub.seeding == gen {
		s.mu.Unlock()
		return nil
	}
	sub.seeding = gen
	s.mu.Unlock()

	err := sub.seed(ctx)

	s.mu.Lock()
	if sub.seeding == gen {
		sub.seeding = 0
	}
	if err == nil {
		sub.seeded = max(sub.seeded, gen)
	}
	s.mu.Unlock()
	if err != nil {
		return fmt.Errorf("%w: %s: %w", errSeedFailed, sub.name, err)
	}
	return nil
}

// claim reserves sub for conn while it is still current, so a Subscribe racing
// a reconnect activates exactly once, and never on a replaced connection. It
// returns the generation claimed, which release and markLive must be given.
func (s *Supervisor) claim(sub *subscription, conn Conn) (uint64, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil || conn != s.conn || sub.gen == s.gen {
		return 0, false
	}
	sub.gen = s.gen
	return sub.gen, true
}

// release undoes a claim whose subscribe failed, so the next connect retries it.
// It only clears the claim gen still holds: a failure from a replaced generation
// arriving late must not clear the claim the current one took.
func (s *Supervisor) release(sub *subscription, gen uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sub.gen == gen {
		sub.gen = 0
	}
}

// markLive records that the subscribe for gen succeeded, unless a newer claim
// has replaced it, in which case that claim's own activation reports instead.
func (s *Supervisor) markLive(sub *subscription, gen uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sub.gen == gen {
		sub.live = gen
	}
}
