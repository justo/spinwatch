package hostcmd

import (
	"context"
	"errors"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"
)

func shellFollower(script string) func(context.Context) *exec.Cmd {
	return func(ctx context.Context) *exec.Cmd { return exec.CommandContext(ctx, "sh", "-c", script) }
}

func TestFollowLines_DeliversEachLineThenReportsTheExit(t *testing.T) {
	var lines []string
	err := followLines(context.Background(), "zpool", shellFollower(`printf 'a\n\n  b = 1\n'`),
		func(line string) { lines = append(lines, line) })
	if want := []string{"a", "", "  b = 1"}; !reflect.DeepEqual(lines, want) {
		t.Fatalf("lines = %q, want %q", lines, want)
	}
	if err == nil || !strings.Contains(err.Error(), "exited on its own") {
		t.Fatalf("a follower finishing by itself must be an error, got %v", err)
	}
}

func TestFollowLines_ClassifiesAMissingHostBinary(t *testing.T) {
	script := `echo "nsenter: failed to execute zpool: No such file or directory" >&2; exit 127`
	err := followLines(context.Background(), "zpool", shellFollower(script), func(string) {})
	if !errors.Is(err, ErrHostBinaryNotFound) {
		t.Fatalf("err = %v, want ErrHostBinaryNotFound", err)
	}
}

func TestFollowLines_KeepsTheTargetsOwnReason(t *testing.T) {
	err := followLines(context.Background(), "zpool",
		shellFollower(`echo "cannot get event: signal received" >&2; exit 255`), func(string) {})
	if err == nil || !strings.Contains(err.Error(), "cannot get event: signal received") {
		t.Fatalf("err = %v, want zpool's stderr carried on it", err)
	}
}

func TestFollowLines_CancelStopsABlockedFollower(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	got := make(chan string, 1)
	done := make(chan error, 1)
	go func() {
		done <- followLines(ctx, "zpool", shellFollower(`echo ready; exec sleep 60`),
			func(line string) { got <- line })
	}()
	<-got
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("follower did not stop on cancel")
	}
}
