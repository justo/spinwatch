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

	for _, v := range got.Vdevs[1:] {
		if v.State != "ONLINE" {
			t.Errorf("%s State = %q, want ONLINE — healthy siblings must not inherit the pool state", v.Device, v.State)
		}
	}
}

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
	for _, v := range got.Vdevs {
		if v.Group != "raidz1-0" {
			t.Errorf("space-indented leaf %s: group = %q, want raidz1-0", v.Device, v.Group)
		}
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
	if len(got.Vdevs) != 2 {
		t.Fatalf("got %d vdevs, want 2", len(got.Vdevs))
	}
	for _, v := range got.Vdevs {
		if v.State != "ONLINE" {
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

func TestParsePoolStatus_TrimColumnAfterFault(t *testing.T) {
	got, ok := parsePoolStatus("pool2", trimColumnStatus)
	if !ok || len(got.Vdevs) != 3 {
		t.Fatalf("parsed %d vdevs (ok=%v), want 3", len(got.Vdevs), ok)
	}
	faulted := got.Vdevs[0]
	if faulted.Trim != "untrimmed" {
		t.Errorf("Trim = %q, want untrimmed", faulted.Trim)
	}
	if got.Vdevs[2].Trim != "trim unsupported" {
		t.Errorf("Trim = %q, want \"trim unsupported\"", got.Vdevs[2].Trim)
	}
}

func TestParseScanState_ResilveringAlongsideTrimColumn(t *testing.T) {
	const status = "state: ONLINE\nconfig:\n\t/dev/sda1  ONLINE  0 0 2  (resilvering)  (untrimmed)\n"
	if kinds := parseScanState(status); len(kinds) != 1 || kinds[0] != Resilver {
		t.Errorf("kinds = %v, want [resilver]", kinds)
	}
	got, _ := parsePoolStatus("pool2", status)
	if len(got.Vdevs) != 1 {
		t.Fatalf("parsed %d vdevs, want 1", len(got.Vdevs))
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
	if spare.Device != "/dev/sdh1" || spare.State != "UNAVAIL" || spare.Class != ClassSpare {
		t.Errorf("broken spare = %+v, want /dev/sdh1 UNAVAIL spare", spare)
	}
}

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
