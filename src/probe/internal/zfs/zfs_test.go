package zfs

import (
	"io"
	"log/slog"
	"testing"
	"time"
)

// --- parseScanState ---

func TestParseScanState(t *testing.T) {
	tests := []struct {
		name   string
		status string
		want   []Kind
	}{
		{
			name: "scrub in progress",
			status: `  pool: tank
 state: ONLINE
  scan: scrub in progress since Mon Jun  9 02:00:00 2026
	1.20T scanned at 1.50G/s, 800G issued at 1.00G/s, 4.00T total`,
			want: []Kind{Scrub},
		},
		{
			name: "finished scrub does not match",
			status: `  pool: tank
  scan: scrub repaired 0B in 02:13:45 with 0 errors on Mon Jun  9 04:13:45 2026`,
			want: nil,
		},
		{
			name:   "resilver in progress",
			status: `  scan: resilver in progress since ...`,
			want:   []Kind{Resilver},
		},
		{
			name: "trimming vdev",
			status: `	NAME        STATE     READ WRITE CKSUM
	tank        ONLINE       0     0     0
	  sda       ONLINE       0     0     0  (trimming)`,
			want: []Kind{Trim},
		},
		// String literals, not fixtures: zpool status -t during a trim has not
		// been captured (#620), so these are the source's wording.
		{
			name: "-t: active trim",
			status: `	NAME        STATE     READ WRITE CKSUM
	tank        ONLINE       0     0     0
	  sda       ONLINE       0     0     0  (12% trimmed, started at Mon Jun  9 04:13:45 2026)`,
			want: []Kind{Trim},
		},
		{
			name:   "-t: suspended trim does not match",
			status: `	  sda       ONLINE       0     0     0  (12% trimmed, suspended, started at Mon Jun  9 04:13:45 2026)`,
			want:   nil,
		},
		{
			name:   "-t: completed trim does not match",
			status: `	  sda       ONLINE       0     0     0  (100% trimmed, completed at Mon Jun  9 04:13:45 2026)`,
			want:   nil,
		},
		{
			name:   "-t: untrimmed does not match",
			status: `	  sda       ONLINE       0     0     0  (untrimmed)`,
			want:   nil,
		},
		{
			name: "healthy idle pool",
			status: `  pool: tank
 state: ONLINE
  scan: none requested`,
			want: nil,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := parseScanState(tc.status)
			if len(got) != len(tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Errorf("got %v, want %v", got, tc.want)
				}
			}
		})
	}
}

// --- parsePoolHealth ---

func TestParsePoolHealth(t *testing.T) {
	tests := []struct {
		name   string
		status string
		want   string
		ok     bool
	}{
		{
			name: "healthy pool",
			status: `  pool: tank
 state: ONLINE
  scan: scrub repaired 0B in 02:13:45 with 0 errors on Mon Jun  9 04:13:45 2026
config:

	NAME        STATE     READ WRITE CKSUM
	tank        ONLINE       0     0     0
	  sda       ONLINE       0     0     0

errors: No known data errors`,
			want: "ONLINE",
			ok:   true,
		},
		{
			name: "degraded pool with failed vdev",
			status: `  pool: pool2
 state: DEGRADED
status: One or more devices could not be opened.  Sufficient replicas exist for
	the pool to continue functioning in a degraded state.
action: Attach the missing device and online it using 'zpool online'.
config:

	NAME        STATE     READ WRITE CKSUM
	pool2       DEGRADED     0     0     0
	  mirror-0  DEGRADED     0     0     0
	    sdb     ONLINE       0     0     0
	    sdc     UNAVAIL      0     0     0  cannot open

errors: No known data errors`,
			want: "DEGRADED",
			ok:   true,
		},
		{
			name:   "empty output",
			status: "",
			ok:     false,
		},
		{
			name:   "error output has no state line",
			status: "cannot open 'pool2': no such pool",
			ok:     false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := parsePoolHealth(tc.status)
			if ok != tc.ok || got != tc.want {
				t.Errorf("parsePoolHealth = (%q, %v), want (%q, %v)", got, ok, tc.want, tc.ok)
			}
		})
	}
}

// --- ActivityStore ---

func TestActivityStore_QueryWindowAndPool(t *testing.T) {
	s := NewActivityStore(10)
	base := time.Unix(1000, 0)
	s.Add(Activity{Pool: "tank", Kind: Scrub, At: base})
	s.Add(Activity{Pool: "tank", Kind: Scrub, At: base.Add(5 * time.Second)})
	s.Add(Activity{Pool: "pool2", Kind: Trim, At: base.Add(5 * time.Second)})

	// Window covering both tank samples, filtered to tank.
	got := s.Query("tank", base.Add(-time.Second), base.Add(10*time.Second))
	if len(got) != 2 {
		t.Fatalf("tank in window: got %d, want 2", len(got))
	}

	// Empty pool matches all.
	if all := s.Query("", base, base.Add(10*time.Second)); len(all) != 3 {
		t.Errorf("all pools: got %d, want 3", len(all))
	}

	// Out-of-window excluded.
	if none := s.Query("tank", base.Add(time.Hour), base.Add(2*time.Hour)); len(none) != 0 {
		t.Errorf("out of window: got %d, want 0", len(none))
	}
}

// --- Sensor ---

func TestSensor_SampleRecordsDetectedKinds(t *testing.T) {
	store := NewActivityStore(10)
	s := NewSensor(store, NewStatusReader(), func() []string { return []string{"tank"} },
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.statusFn = func(pool string) (string, error) {
		return "  scan: scrub in progress since ...", nil
	}

	s.sample()

	got := store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	if len(got) != 1 || got[0].Kind != Scrub || got[0].Pool != "tank" {
		t.Fatalf("expected one tank scrub sample, got %v", got)
	}
}

// Sequential resilver: the scan line says "rebuild", but the vdev rows still
// say "(resilvering)". Matching resilver first would mislabel every rebuild.
func TestParseScanState_RebuildBeatsResilver(t *testing.T) {
	const status = `  pool: pool2
 state: DEGRADED
  scan: rebuild in progress since Fri Aug 14 06:30:29 2026
	1.20T / 6.64T scanned, 400G / 6.64T issued at 295M/s
config:

	NAME           STATE     READ WRITE CKSUM
	pool2          DEGRADED     0     0     0
	  mirror-0     DEGRADED     0     0     0
	    /dev/sda1  ONLINE       0     0     0  (resilvering)
`
	kinds := parseScanState(status)
	if len(kinds) != 1 || kinds[0] != Rebuild {
		t.Errorf("parseScanState() = %v, want [rebuild]", kinds)
	}
}

func TestParseScanState_InitializeAndExpand(t *testing.T) {
	cases := map[string]Kind{
		"	    /dev/sda1  ONLINE       0     0     0  (initializing)":   Initialize,
		"  scan: expansion in progress since Fri Aug 14 06:30:29 2026": Expand,
	}
	for line, want := range cases {
		kinds := parseScanState(" state: ONLINE\n" + line + "\n")
		if len(kinds) != 1 || kinds[0] != want {
			t.Errorf("parseScanState(%q) = %v, want [%s]", line, kinds, want)
		}
	}
}

// A completed run of any kind must stay quiet, or a pool looks permanently
// busy after its last scrub.
func TestParseScanState_CompletedRunsDoNotMatch(t *testing.T) {
	for _, line := range []string{
		"  scan: scrub repaired 6.32M in 05:57:34 with 0 errors on Fri Aug 14 06:30:29 2026",
		"  scan: resilvered 72.1G in 02:11:04 with 0 errors on Fri Aug 14 06:30:29 2026",
	} {
		if kinds := parseScanState(" state: ONLINE\n" + line + "\n"); len(kinds) != 0 {
			t.Errorf("parseScanState(%q) = %v, want none", line, kinds)
		}
	}
}
