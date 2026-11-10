package hostcmd

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
)

func nsenterCapture(t *testing.T, name string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "nsenter", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return body
}

// exitErr produces a real *exec.ExitError with the given status, which is what
// classifyHostErr unwraps — a hand-rolled error would take a different path.
func exitErr(t *testing.T, code int) error {
	t.Helper()
	err := exec.Command("sh", "-c", "exit "+strconv.Itoa(code)).Run()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != code {
		t.Fatalf("could not produce an ExitError with code %d: %v", code, err)
	}
	return err
}

// The two diagnostics carry opposite remediations: install something on the
// host, or fix the probe's own deployment. Both are now read from output a real
// nsenter produced rather than from memory of util-linux (#282).
func TestClassifyHostErr_Captured(t *testing.T) {
	missing := classifyHostErr("hdparm", exitErr(t, 127), nsenterCapture(t, "missing-binary.txt"))
	if !errors.Is(missing, ErrHostBinaryNotFound) {
		t.Errorf("missing binary classified as %v, want ErrHostBinaryNotFound", missing)
	}

	denied := classifyHostErr("hdparm", exitErr(t, 1), nsenterCapture(t, "no-namespace.txt"))
	if !errors.Is(denied, ErrHostNamespace) {
		t.Errorf("namespace denial classified as %v, want ErrHostNamespace", denied)
	}

	// Dropping privileged without SYS_PTRACE and apparmor:unconfined fails at
	// setns rather than at open (#148).
	reassoc := classifyHostErr("hdparm", exitErr(t, 1), nsenterCapture(t, "no-ptrace.txt"))
	if !errors.Is(reassoc, ErrHostNamespace) {
		t.Errorf("setns denial classified as %v, want ErrHostNamespace", reassoc)
	}

	// A target that failed on its own terms is neither: the probe must not tell
	// the operator to fix a deployment that is fine.
	plain := classifyHostErr("zpool", exitErr(t, 1), []byte("cannot open 'pool9': no such pool"))
	if errors.Is(plain, ErrHostBinaryNotFound) || errors.Is(plain, ErrHostNamespace) {
		t.Errorf("a target's own failure classified as a deployment fault: %v", plain)
	}
}
