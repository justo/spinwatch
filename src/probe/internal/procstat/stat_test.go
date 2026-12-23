package procstat

import "testing"

func TestStartTicks(t *testing.T) {
	// Field 22 follows a process name that can contain spaces and closing parentheses.
	const prefix = "77 (a b) c) S 1 77 77 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 "
	got, err := StartTicks(prefix + "4242 1000 10 18446744073709551615")
	if err != nil || got != 4242 {
		t.Errorf("got %d, %v", got, err)
	}
	for _, stat := range []string{
		"77 (no closing parenthesis",
		"77 (x) S 1 2",
		prefix + "-1",
		prefix + "invalid 4242",
		prefix + "18446744073709551616",
	} {
		if _, err := StartTicks(stat); err == nil {
			t.Errorf("accepted invalid stat %q", stat)
		}
	}
}
