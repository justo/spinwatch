package hostcmd

import (
	"bufio"
	"context"
	"fmt"
	"os/exec"
	"strings"
)

// stderrCap bounds what a follower keeps of stderr across a run that may last
// for days; only the tail is needed to classify the exit.
const stderrCap = 4096

type tailBuffer struct{ buf []byte }

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.buf = append(t.buf, p...)
	if len(t.buf) > stderrCap {
		t.buf = t.buf[len(t.buf)-stderrCap:]
	}
	return len(p), nil
}

// followLines runs a streaming command, handing each stdout line to onLine. A
// clean exit while ctx is live is still an error: a follower is never meant to
// finish on its own.
func followLines(ctx context.Context, name string, build func(context.Context) *exec.Cmd, onLine func(string)) error {
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := build(runCtx)
	var stderr tailBuffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return classifyHostErr(name, err, nil)
	}

	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		onLine(scanner.Text())
	}
	// Cancel only to kill a child we stopped reading: cancelling after EOF races
	// the reap, and Wait then reports "context canceled" in place of the exit.
	scanErr := scanner.Err()
	if scanErr != nil {
		cancel()
	}
	waitErr := cmd.Wait()

	if ctx.Err() != nil {
		return ctx.Err()
	}
	if scanErr != nil {
		return fmt.Errorf("reading %q output: %w", name, scanErr)
	}
	if waitErr != nil {
		// zpool's own reason ("cannot get event: signal received") is all that
		// distinguishes one exit 255 from another, so it rides on the error.
		classified := classifyHostErr(name, waitErr, stderr.buf)
		if detail := strings.TrimSpace(string(stderr.buf)); classified == waitErr && detail != "" {
			return fmt.Errorf("%w: %s", waitErr, detail)
		}
		return classified
	}
	return fmt.Errorf("%q exited on its own", name)
}
