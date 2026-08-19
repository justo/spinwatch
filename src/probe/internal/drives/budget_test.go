package drives

import (
	"os"
	"testing"
	"time"
)

// shortenSmartctlBudget makes the hostcmd smartctl budget short enough to
// exercise the timeout path in milliseconds. hostcmd owns the budgets, so this
// goes through the environment rather than reaching across the package
// boundary that boundary_test.go exists to protect.
func shortenSmartctlBudget(t *testing.T) func() {
	t.Helper()
	prev, had := os.LookupEnv("SPINWATCH_SMARTCTL_TIMEOUT")
	os.Setenv("SPINWATCH_SMARTCTL_TIMEOUT", (150 * time.Millisecond).String())
	return func() {
		if had {
			os.Setenv("SPINWATCH_SMARTCTL_TIMEOUT", prev)
		} else {
			os.Unsetenv("SPINWATCH_SMARTCTL_TIMEOUT")
		}
	}
}
