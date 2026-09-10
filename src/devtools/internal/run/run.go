// Package run is the only place in this module that executes anything (#271).
// A boundary test keeps os/exec here, mirroring the probe's own rule.
package run

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"regexp"
	"time"
)

// No caller ever supplies a path: Sampler takes a validated id and composes the
// path from constants it owns.

var idPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

var (
	ErrBadID   = errors.New("invalid sampler id")
	ErrMissing = errors.New("sampler not found")
)

// timeout bounds a run. Longer than the polled commands because a
// sampler may walk every drive; short enough that a hung host binary frees the
// page rather than pinning a goroutine for the life of the process.
var timeout = 2 * time.Minute

// maxOutput caps what one run may return. The output is rendered in a
// browser and posted into a chat session, so an unbounded `zpool events -v` on
// a busy pool must be truncated rather than sent whole.
const maxOutput = 1 << 20

// Sampler executes root/group/id.sh with bash, returning combined output
// even on a non-zero exit — "not installed" is a finding, not a failure.
func Sampler(root, group, id string) ([]byte, error) {
	if !idPattern.MatchString(group) || !idPattern.MatchString(id) {
		return nil, fmt.Errorf("%w: %q/%q", ErrBadID, group, id)
	}
	path := filepath.Join(root, group, id+".sh")

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/bin/bash", path)
	// No inherited environment: a sampler reads the host through nsenter, and
	// the probe's own env carries the platform API key.
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "SPINWATCH_SAMPLER=" + id}

	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()

	body := out.Bytes()
	if len(body) > maxOutput {
		body = append(body[:maxOutput:maxOutput], []byte("\n\n[truncated]\n")...)
	}
	if ctx.Err() != nil {
		return body, fmt.Errorf("sampler %s timed out after %s", id, timeout)
	}
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		return body, fmt.Errorf("running sampler %s: %w", id, err)
	}
	return body, nil
}
