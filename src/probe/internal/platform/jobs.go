package platform

import (
	"context"
	"encoding/json"
	"time"

	truenas "github.com/truenas/api-client-go"
)

// WatchJobs feeds apply every core.get_jobs record for the given methods: the
// ones already in middleware's history at each (re)connect, then each added or
// changed job as it happens (#237). apply must be safe for concurrent use; the
// client runs each callback on its own goroutine. seeded runs after each seed
// that succeeds with when it was asked for, so "no jobs yet" can be told from
// "never asked" and a job the seed no longer lists can be closed.
func (s *Supervisor) WatchJobs(ctx context.Context, methods []string, apply func(json.RawMessage), seeded func(rows []json.RawMessage, asked time.Time)) error {
	seed := func(ctx context.Context) error {
		asked := time.Now()
		var rows []json.RawMessage
		filters := []any{[]any{"method", "in", methods}}
		if err := s.Call(ctx, "core.get_jobs", &rows, filters); err != nil {
			return err
		}
		for _, row := range rows {
			apply(row)
		}
		seeded(rows, asked)
		return nil
	}
	return s.Subscribe(ctx, "core.get_jobs", seed, func(_ string, params *truenas.CollectionUpdateParams) {
		if params != nil && len(params.Fields) > 0 {
			apply(params.Fields)
		}
	})
}
