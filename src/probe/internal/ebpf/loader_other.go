//go:build !linux || !amd64

package ebpf

import "log/slog"

// Config is what Open needs; see loader_linux.go.
type Config struct {
	Log        *slog.Logger
	Bytes      bool
	TxgWriters bool
}

// Capture exists only on linux/amd64, the one platform TrueNAS ships; here Open always fails.
type Capture struct{}

// Open always fails here.
func Open(Config) (*Capture, error) { return nil, ErrUnsupported }

func (*Capture) Report() Report {
	return Report{Verdict: VerdictFailed, Reason: ErrUnsupported.Error()}
}
func (*Capture) Drain() Snapshot                    { return Snapshot{} }
func (*Capture) SetWatchedDatasets([]Dataset) error { return ErrUnsupported }
func (*Capture) SetWatchedPools([]string) error     { return ErrUnsupported }
func (*Capture) Close() error                       { return nil }

func (*Capture) SetTxgWriters(bool) {}
