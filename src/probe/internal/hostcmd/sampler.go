package hostcmd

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

// Sampler scripts are the one thing this package runs that is not a fixed argv
// (#271). The safety property is that no caller ever supplies a path: RunSampler
// takes a validated id and composes the path from constants it owns.

var samplerID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

var (
	ErrBadSamplerID   = errors.New("invalid sampler id")
	ErrSamplerMissing = errors.New("sampler not found")
)

// timeoutSampler bounds a run. Longer than the polled commands because a
// sampler may walk every drive; short enough that a hung host binary frees the
// page rather than pinning a goroutine for the life of the process.
var timeoutSampler = 2 * time.Minute

// maxSamplerOutput caps what one run may return. The output is rendered in a
// browser and posted into a chat session, so an unbounded `zpool events -v` on
// a busy pool must be truncated rather than sent whole.
const maxSamplerOutput = 1 << 20

// RunSampler executes root/group/id.sh with bash, returning combined output
// even on a non-zero exit — "not installed" is a finding, not a failure.
func RunSampler(root, group, id string) ([]byte, error) {
	if !samplerID.MatchString(group) || !samplerID.MatchString(id) {
		return nil, fmt.Errorf("%w: %q/%q", ErrBadSamplerID, group, id)
	}
	path := filepath.Join(root, group, id+".sh")

	ctx, cancel := context.WithTimeout(context.Background(), timeoutSampler)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/bin/bash", path)
	// No inherited environment: a sampler reads the host through nsenter, and
	// the probe's own env carries the platform API key.
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "SPINWATCH_SAMPLER=" + id}

	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()

	body := out.Bytes()
	if len(body) > maxSamplerOutput {
		body = append(body[:maxSamplerOutput:maxSamplerOutput], []byte("\n\n[truncated]\n")...)
	}
	if ctx.Err() != nil {
		return body, fmt.Errorf("sampler %s timed out after %s", id, timeoutSampler)
	}
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		return body, fmt.Errorf("running sampler %s: %w", id, err)
	}
	return body, nil
}
