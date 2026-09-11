package zfs

import (
	"os"
	"path/filepath"
	"testing"
)

func statusFixture(t *testing.T, name string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "zpool-status", name))
	if err != nil {
		t.Fatalf("reading fixture %s: %v", name, err)
	}
	return string(body)
}

func TestParsePoolStatus_HealthyFixture(t *testing.T) {
	got, ok := parsePoolStatus("tank", statusFixture(t, "healthy-mirror.txt"))
	if !ok {
		t.Fatal("no state line found")
	}
	if got.Health != "ONLINE" {
		t.Errorf("health = %q", got.Health)
	}
	if got.StatusText != "" {
		t.Errorf("healthy pool carried status text: %q", got.StatusText)
	}
	if got.ErrorsText != "No known data errors" {
		t.Errorf("errors = %q", got.ErrorsText)
	}
	if len(got.Vdevs) != 4 {
		t.Fatalf("got %d leaf vdevs, want 4: %+v", len(got.Vdevs), got.Vdevs)
	}
	for _, vdev := range got.Vdevs {
		if vdev.State != "ONLINE" || vdev.Read|vdev.Write|vdev.Cksum != 0 {
			t.Errorf("unexpected leaf: %+v", vdev)
		}
	}
	// A completed scrub must not register as work in progress, or every pool
	// looks permanently busy after its last scrub.
	if kinds := parseScanState(statusFixture(t, "healthy-mirror.txt")); len(kinds) != 0 {
		t.Errorf("finished scrub registered as in progress: %v", kinds)
	}
}

// The point of #209: a degraded pool must name the drive that caused it.
func TestParsePoolStatus_DegradedNamesTheDrive(t *testing.T) {
	got, ok := parsePoolStatus("tank", statusFixture(t, "degraded-faulted.txt"))
	if !ok {
		t.Fatal("no state line found")
	}
	if got.Health != "DEGRADED" {
		t.Errorf("health = %q", got.Health)
	}
	var faulted *Vdev
	for i, vdev := range got.Vdevs {
		if vdev.State == "FAULTED" {
			faulted = &got.Vdevs[i]
		}
	}
	if faulted == nil {
		t.Fatalf("no faulted leaf in %+v", got.Vdevs)
	}
	if faulted.Device != "/dev/sdb1" {
		t.Errorf("faulted device = %q", faulted.Device)
	}
	if faulted.Read != 12 || faulted.Write != 47 || faulted.Cksum != 3 {
		t.Errorf("counters = %d/%d/%d", faulted.Read, faulted.Write, faulted.Cksum)
	}
	if faulted.Note != "too many errors" {
		t.Errorf("note = %q", faulted.Note)
	}
	// status: and action: are separate paragraphs with continuation lines; the
	// two must not run together, which is what topLevelKeys exists to prevent.
	if got.StatusText != "One or more devices are faulted in response to persistent errors. Sufficient replicas exist for the pool to continue functioning in a degraded state." {
		t.Errorf("status text = %q", got.StatusText)
	}
}

func TestParseScanState_Fixtures(t *testing.T) {
	cases := []struct {
		fixture string
		want    []Kind
	}{
		{"resilvering.txt", []Kind{Resilver}},
		{"raidz2-abbreviated.txt", []Kind{Scrub}},
		// "resilvered ... on <date>" is finished work, not work in progress.
		{"spare-in-use.txt", nil},
	}
	for _, tc := range cases {
		t.Run(tc.fixture, func(t *testing.T) {
			got := parseScanState(statusFixture(t, tc.fixture))
			if len(got) != len(tc.want) {
				t.Fatalf("kinds = %v, want %v", got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Errorf("kinds = %v, want %v", got, tc.want)
				}
			}
		})
	}
}

// A spare is not a member: AVAIL is a healthy idle spare, and INUSE trails free
// text where the counters would be. Counted as members they grade `warning`.
func TestParseVdevs_SkipsSpares(t *testing.T) {
	got, ok := parsePoolStatus("tank", statusFixture(t, "spare-in-use.txt"))
	if !ok {
		t.Fatal("no state line found")
	}
	for _, vdev := range got.Vdevs {
		if vdev.State == "AVAIL" || vdev.State == "INUSE" {
			t.Errorf("spare reported as a member: %+v", vdev)
		}
	}
}

// Any non-zero counter means the same thing to a reader, but a value the
// parser cannot read must not silently become zero-with-confidence.
func TestParseCount_Abbreviated(t *testing.T) {
	got, ok := parsePoolStatus("pool2", statusFixture(t, "raidz2-abbreviated.txt"))
	if !ok {
		t.Fatal("no state line found")
	}
	for _, vdev := range got.Vdevs {
		if vdev.Device == "/dev/sdi1" && vdev.Cksum != 1200 {
			t.Errorf("cksum = %d, want 1200 (1.2K)", vdev.Cksum)
		}
	}
}
