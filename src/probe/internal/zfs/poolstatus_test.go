package zfs

import "testing"

// Captured from a live raidz1 whose member faulted out after persistent errors.
// Pool name replaced; device paths are generic. `zpool status -LP` is what
// resolves vdevs to real paths — TrueNAS otherwise names them by partition UUID.
const degradedStatus = `  pool: pool2
 state: DEGRADED
status: One or more devices are faulted in response to persistent errors.
	Sufficient replicas exist for the pool to continue functioning in a
	degraded state.
action: Replace the faulted device, or use 'zpool clear' to mark the device
	repaired.
  scan: scrub repaired 6.32M in 05:57:34 with 0 errors on Fri Aug 14 06:30:29 2026
config:

	NAME           STATE     READ WRITE CKSUM
	pool2          DEGRADED     0     0     0
	  raidz1-0     DEGRADED     0     0     0
	    /dev/sda1  FAULTED     86     0    23  too many errors
	    /dev/sdc1  ONLINE       0     0     0
	    /dev/sdf1  ONLINE       0     0     0

errors: No known data errors
`

// The same pool mid-resilver. Two things matter here: the pool reads ONLINE
// while a member is being rebuilt (so health alone says nothing is wrong), and
// this capture is indented with spaces rather than tabs — the parser must not
// care which.
const resilveringStatus = `  pool: pool2
 state: ONLINE
status: One or more devices is currently being resilvered.  The pool will
        continue to function, possibly in a degraded state.
action: Wait for the resilver to complete.
  scan: resilver in progress since Thu Aug 13 23:46:27 2026
        590G / 6.64T scanned, 216G / 6.64T issued at 295M/s
        72.1G resilvered, 3.18% done, 06:20:43 to go
config:

        NAME           STATE     READ WRITE CKSUM
        pool2          ONLINE       0     0     0
          raidz1-0     ONLINE       0     0     0
            /dev/sda1  ONLINE       0     0     2  (resilvering)
            /dev/sdc1  ONLINE       0     0     0
            /dev/sdf1  ONLINE       0     0     0
`

const healthyStatus = `  pool: pool2
 state: ONLINE
  scan: scrub repaired 0B in 02:11:04 with 0 errors on Sun Aug 10 04:11:05 2026
config:

	NAME           STATE     READ WRITE CKSUM
	pool2          ONLINE       0     0     0
	  mirror-0     ONLINE       0     0     0
	    /dev/sda1  ONLINE       0     0     0
	    /dev/sdb1  ONLINE       0     0     0

errors: No known data errors
`

func TestParsePoolStatus_Degraded(t *testing.T) {
	got, ok := parsePoolStatus("pool2", degradedStatus)
	if !ok {
		t.Fatal("parsePoolStatus() ok = false, want true")
	}
	if got.Health != "DEGRADED" {
		t.Errorf("Health = %q, want DEGRADED", got.Health)
	}
	if len(got.Vdevs) != 3 {
		t.Fatalf("got %d vdevs, want 3 (containers and the pool row must not count): %+v", len(got.Vdevs), got.Vdevs)
	}

	faulted := got.Vdevs[0]
	if faulted.Device != "/dev/sda1" {
		t.Errorf("Device = %q, want /dev/sda1", faulted.Device)
	}
	if faulted.State != "FAULTED" {
		t.Errorf("State = %q, want FAULTED", faulted.State)
	}
	if faulted.Read != 86 || faulted.Write != 0 || faulted.Cksum != 23 {
		t.Errorf("counters = %d/%d/%d, want 86/0/23", faulted.Read, faulted.Write, faulted.Cksum)
	}
	// The note is the whole reason a reader knows *why* it faulted.
	if faulted.Note != "too many errors" {
		t.Errorf("Note = %q, want \"too many errors\"", faulted.Note)
	}

	for _, v := range got.Vdevs[1:] {
		if v.State != "ONLINE" {
			t.Errorf("%s State = %q, want ONLINE — healthy siblings must not inherit the pool state", v.Device, v.State)
		}
	}
}

// The status paragraph wraps across lines. Truncating at the first line would
// drop the half that says the pool is still serving data.
func TestParsePoolStatus_JoinsWrappedStatusParagraph(t *testing.T) {
	got, _ := parsePoolStatus("pool2", degradedStatus)
	want := "One or more devices are faulted in response to persistent errors. " +
		"Sufficient replicas exist for the pool to continue functioning in a degraded state."
	if got.StatusText != want {
		t.Errorf("StatusText = %q, want %q", got.StatusText, want)
	}
	if got.ErrorsText != "No known data errors" {
		t.Errorf("ErrorsText = %q, want %q", got.ErrorsText, "No known data errors")
	}
}

// A continuation line ending the previous field would swallow `action:` into
// `status:`. Fields must stay separate.
func TestParsePoolStatus_FieldsDoNotBleed(t *testing.T) {
	got, _ := parsePoolStatus("pool2", degradedStatus)
	if got.StatusText == "" {
		t.Fatal("StatusText empty")
	}
	for _, leaked := range []string{"Replace the faulted device", "scrub repaired"} {
		if contains(got.StatusText, leaked) {
			t.Errorf("StatusText leaked a later field: %q contains %q", got.StatusText, leaked)
		}
	}
}

// The case that was invisible before #209: pool reads ONLINE while a member is
// resilvering, so health alone reports nothing wrong.
func TestParsePoolStatus_ResilveringPoolReadsOnline(t *testing.T) {
	got, ok := parsePoolStatus("pool2", resilveringStatus)
	if !ok {
		t.Fatal("parsePoolStatus() ok = false, want true")
	}
	if got.Health != "ONLINE" {
		t.Errorf("Health = %q, want ONLINE", got.Health)
	}
	if len(got.Vdevs) != 3 {
		t.Fatalf("got %d vdevs, want 3", len(got.Vdevs))
	}
	if got.Vdevs[0].Cksum != 2 {
		t.Errorf("Cksum = %d, want 2", got.Vdevs[0].Cksum)
	}
	if got.Vdevs[0].Note != "(resilvering)" {
		t.Errorf("Note = %q, want (resilvering)", got.Vdevs[0].Note)
	}
}

// Whether the capture arrives tab- or space-indented is a property of how the
// text was transported, not of the format. Both must parse identically.
func TestParsePoolStatus_IndentationAgnostic(t *testing.T) {
	got, ok := parsePoolStatus("pool2", resilveringStatus)
	if !ok || len(got.Vdevs) != 3 {
		t.Fatalf("space-indented capture parsed %d vdevs (ok=%v), want 3", len(got.Vdevs), ok)
	}
	if got.StatusText == "" {
		t.Error("StatusText empty on a space-indented capture")
	}
}

func TestParsePoolStatus_Healthy(t *testing.T) {
	got, ok := parsePoolStatus("pool2", healthyStatus)
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if got.Health != "ONLINE" {
		t.Errorf("Health = %q, want ONLINE", got.Health)
	}
	if got.StatusText != "" {
		t.Errorf("StatusText = %q, want empty on a healthy pool", got.StatusText)
	}
	if len(got.Vdevs) != 2 {
		t.Fatalf("got %d vdevs, want 2", len(got.Vdevs))
	}
	for _, v := range got.Vdevs {
		if v.State != "ONLINE" || v.Read != 0 || v.Cksum != 0 {
			t.Errorf("unexpected vdev %+v", v)
		}
	}
}

func TestParsePoolStatus_NoStateLine(t *testing.T) {
	if _, ok := parsePoolStatus("pool2", ""); ok {
		t.Error("ok = true for empty output, want false")
	}
	if _, ok := parsePoolStatus("pool2", "cannot open 'pool2': no such pool"); ok {
		t.Error("ok = true for an error message, want false")
	}
}

func TestParseCount(t *testing.T) {
	cases := map[string]uint64{"0": 0, "86": 86, "23": 23, "1.2K": 1200, "3M": 3_000_000, "-": 0, "": 0}
	for in, want := range cases {
		if got := parseCount(in); got != want {
			t.Errorf("parseCount(%q) = %d, want %d", in, got, want)
		}
	}
}

func contains(haystack, needle string) bool {
	return len(haystack) >= len(needle) && (func() bool {
		for i := 0; i+len(needle) <= len(haystack); i++ {
			if haystack[i:i+len(needle)] == needle {
				return true
			}
		}
		return false
	})()
}

// A spare sits in the config block looking like a member. Reported as one it
// grades `warning`, so a healthy idle spare would tint its whole timeline and
// be counted among "devices that are not ONLINE".
func TestParsePoolStatus_SkipsSpares(t *testing.T) {
	const withSpares = `  pool: tank
 state: ONLINE
config:

	NAME          STATE     READ WRITE CKSUM
	tank          ONLINE       0     0     0
	  mirror-0    ONLINE       0     0     0
	    /dev/sda1  ONLINE      0     0     0
	    /dev/sdb1  ONLINE      0     0     0
	spares
	  /dev/sdg    AVAIL
	  /dev/sdh    INUSE     currently in use

errors: No known data errors
`
	got, ok := parsePoolStatus("tank", withSpares)
	if !ok {
		t.Fatal("parsePoolStatus() ok = false, want true")
	}
	if len(got.Vdevs) != 2 {
		t.Fatalf("got %d vdevs, want 2 (spares must not count): %+v", len(got.Vdevs), got.Vdevs)
	}
	for _, v := range got.Vdevs {
		if v.Device != "/dev/sda1" && v.Device != "/dev/sdb1" {
			t.Errorf("unexpected vdev %q — a spare was counted as a member", v.Device)
		}
	}
}

// `zpool status -t` — what the probe actually runs — adds a trim column to
// every leaf, and a faulted member carries both it and its state note (#288).
const trimColumnStatus = `  pool: pool2
 state: DEGRADED
status: One or more devices are faulted in response to persistent errors.
action: Replace the faulted device.
  scan: scrub repaired 0B in 02:11:04 with 0 errors on Sun Aug 10 04:11:05 2026
config:

	NAME           STATE     READ WRITE CKSUM
	pool2          DEGRADED     0     0     0
	  raidz1-0     DEGRADED     0     0     0
	    /dev/sda1  FAULTED     86     0    23  too many errors  (untrimmed)
	    /dev/sdc1  ONLINE       0     0     0  (untrimmed)
	    /dev/sdf1  ONLINE       0     0     0  (trim unsupported)

errors: No known data errors
`

func TestParsePoolStatus_TrimColumnDoesNotBecomeANote(t *testing.T) {
	got, ok := parsePoolStatus("pool2", trimColumnStatus)
	if !ok || len(got.Vdevs) != 3 {
		t.Fatalf("parsed %d vdevs (ok=%v), want 3", len(got.Vdevs), ok)
	}
	faulted := got.Vdevs[0]
	if faulted.Note != "too many errors" {
		t.Errorf("Note = %q, want \"too many errors\" — the trim column must not ride along", faulted.Note)
	}
	if faulted.Trim != "untrimmed" {
		t.Errorf("Trim = %q, want untrimmed", faulted.Trim)
	}
	for _, v := range got.Vdevs[1:] {
		if v.Note != "" {
			t.Errorf("%s Note = %q, want empty — a trim annotation is not a reason a vdev is in its state", v.Device, v.Note)
		}
	}
	if got.Vdevs[2].Trim != "trim unsupported" {
		t.Errorf("Trim = %q, want \"trim unsupported\"", got.Vdevs[2].Trim)
	}
}

// (resilvering) is a state annotation, not a trim one, and must survive
// alongside the trim column.
func TestParsePoolStatus_ResilveringSurvivesTrimColumn(t *testing.T) {
	got, _ := parsePoolStatus("pool2", "state: ONLINE\nconfig:\n\t/dev/sda1  ONLINE  0 0 2  (resilvering)  (untrimmed)\n")
	if len(got.Vdevs) != 1 {
		t.Fatalf("parsed %d vdevs, want 1", len(got.Vdevs))
	}
	if got.Vdevs[0].Note != "(resilvering)" {
		t.Errorf("Note = %q, want (resilvering)", got.Vdevs[0].Note)
	}
	if got.Vdevs[0].Trim != "untrimmed" {
		t.Errorf("Trim = %q, want untrimmed", got.Vdevs[0].Trim)
	}
}

// No capture of a broken spare exists (#310); the row shape is a guess. A pool
// reads ONLINE with a dead spare, so the spare's own row is the only report.
func TestParsePoolStatus_ReportsBrokenSpare(t *testing.T) {
	const brokenSpare = `  pool: tank
 state: ONLINE
config:

	NAME          STATE     READ WRITE CKSUM
	tank          ONLINE       0     0     0
	  mirror-0    ONLINE       0     0     0
	    /dev/sda1  ONLINE      0     0     0
	    /dev/sdb1  ONLINE      0     0     0
	spares
	  /dev/sdg1    AVAIL
	  /dev/sdh1    UNAVAIL   cannot open

errors: No known data errors
`
	got, _ := parsePoolStatus("tank", brokenSpare)
	if len(got.Vdevs) != 3 {
		t.Fatalf("got %d vdevs, want 3 (two members and the broken spare): %+v", len(got.Vdevs), got.Vdevs)
	}
	spare := got.Vdevs[2]
	if spare.Device != "/dev/sdh1" || spare.State != "UNAVAIL" || spare.Class != ClassSpare || spare.Note != "cannot open" {
		t.Errorf("broken spare = %+v, want /dev/sdh1 UNAVAIL spare, note \"cannot open\"", spare)
	}
}

// The GUID row's indentation still needs a capture (#563).
func TestParsePoolStatus_GUIDLeafKeepsItsVdevGroup(t *testing.T) {
	status := "  pool: tank\n state: DEGRADED\nconfig:\n\n" +
		"\tNAME                      STATE     READ WRITE CKSUM\n" +
		"\ttank                      DEGRADED     0     0     0\n" +
		"\t  raidz2-0                DEGRADED     0     0     0\n" +
		"\t    /dev/sda1             ONLINE       0     0     0\n" +
		"\t    1234567890123456789   UNAVAIL      0     0     0  was /dev/sdb1\n" +
		"\t    /dev/sdc1             ONLINE       0     0     0\n" +
		"\nerrors: No known data errors\n"
	got, _ := parsePoolStatus("tank", status)
	if len(got.Vdevs) != 3 {
		t.Fatalf("vdevs = %+v, want two paths and one GUID", got.Vdevs)
	}
	for _, vdev := range got.Vdevs {
		if vdev.Group != "raidz2-0" {
			t.Errorf("%s group = %q, want raidz2-0", vdev.Device, vdev.Group)
		}
	}
	removed := got.Vdevs[1]
	if removed.Device != "1234567890123456789" || removed.State != "UNAVAIL" || removed.Class != ClassData {
		t.Errorf("removed leaf = %+v, want the GUID as an UNAVAIL data leaf", removed)
	}
}
