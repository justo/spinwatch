package platform

import (
	"context"
	"encoding/json"

	truenas "github.com/truenas/api-client-go"
)

// WatchJobs feeds apply every core.get_jobs record for the given methods: the
// ones already in middleware's history at each (re)connect, then each added or
// changed job as it happens (#237). apply must be safe for concurrent use; the
// client runs each callback on its own goroutine. seeded runs after each seed
// that succeeds, so "no jobs yet" can be told from "never asked".
func (s *Supervisor) WatchJobs(ctx context.Context, methods []string, apply func(json.RawMessage), seeded func()) error {
	seed := func(ctx context.Context) error {
		var rows []json.RawMessage
		filters := []any{[]any{"method", "in", methods}}
		if err := s.Call(ctx, "core.get_jobs", &rows, filters); err != nil {
			return err
		}
		for _, row := range rows {
			apply(row)
		}
		seeded()
		return nil
	}
	return s.Subscribe(ctx, "core.get_jobs", seed, func(_ string, params *truenas.CollectionUpdateParams) {
		if params != nil && len(params.Fields) > 0 {
			apply(params.Fields)
		}
	})
}
