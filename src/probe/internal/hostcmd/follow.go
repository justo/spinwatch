package hostcmd

import (
	"bufio"
	"context"
	"fmt"
	"os/exec"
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
	scanErr := scanner.Err()
	cancel()
	waitErr := cmd.Wait()

	if ctx.Err() != nil {
		return ctx.Err()
	}
	if scanErr != nil {
		return fmt.Errorf("reading %q output: %w", name, scanErr)
	}
	if waitErr != nil {
		return classifyHostErr(name, waitErr, stderr.buf)
	}
	return fmt.Errorf("%q exited on its own", name)
}
