package hostcmd

import (
	"strings"
	"testing"
)

// TestHostCommandNsenterPrefix locks in the host-execution contract: every
// host binary runs through nsenter into PID 1's mount namespace, so the
// host's own copy (matching its kernel modules) is the one that executes.
func TestHostCommandNsenterPrefix(t *testing.T) {
	cmd := hostCommand("zpool", "status", "-t", "tank")

	if base := cmd.Args[0]; !strings.HasSuffix(base, "nsenter") {
		t.Fatalf("host command must run via nsenter, got %q", base)
	}
	want := []string{"--target", "1", "--mount", "--", "zpool", "status", "-t", "tank"}
	got := cmd.Args[1:]
	if len(got) != len(want) {
		t.Fatalf("args = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("args[%d] = %q, want %q (full: %v)", i, got[i], want[i], got)
		}
	}
}
