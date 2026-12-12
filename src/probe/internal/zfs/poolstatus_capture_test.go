package zfs

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func readCapture(t *testing.T, name string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "zpool", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return string(body)
}

// The layout every string literal in this package guessed at: log, cache and
// spare sections, which no fixture in the tree had until the rig produced one.
func TestParsePoolStatus_CapturedRaidz2WithLogCacheSpare(t *testing.T) {
	got, ok := parsePoolStatus("pool1", readCapture(t, "status-LP-t-pool1.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if got.Health != "ONLINE" {
		t.Errorf("Health = %q, want ONLINE", got.Health)
	}

	want := []struct {
		device string
		state  string
		class  Class
	}{
		{"/dev/sda1", "ONLINE", ClassData},
		{"/dev/sdb1", "ONLINE", ClassData},
		{"/dev/sdc1", "ONLINE", ClassData},
		{"/dev/sdd1", "ONLINE", ClassData},
		{"/dev/sde1", "ONLINE", ClassLog},
		{"/dev/sdg1", "ONLINE", ClassLog},
		{"/dev/sdh1", "ONLINE", ClassCache},
	}
	if len(got.Vdevs) != len(want) {
		t.Fatalf("got %d vdevs, want %d: %+v", len(got.Vdevs), len(want), got.Vdevs)
	}
	for i, w := range want {
		v := got.Vdevs[i]
		if v.Device != w.device || v.State != w.state || v.Class != w.class {
			t.Errorf("vdev %d = %s %s %s, want %s %s %s", i, v.Device, v.State, v.Class, w.device, w.state, w.class)
		}
		if v.Read != 0 || v.Write != 0 || v.Cksum != 0 {
			t.Errorf("vdev %q: %+v, want zero counters", w.device, v)
		}
		if v.Trim != "untrimmed" {
			t.Errorf("vdev %q: Trim = %q, want untrimmed", w.device, v.Trim)
		}
		if v.Note != "" {
			t.Errorf("vdev %q: Note = %q, want empty — the trim column is not a note (#288)", w.device, v.Note)
		}
	}
}

// `/dev/sdf1  AVAIL  (untrimmed)`: the spare carries the trim column too, with
// no counters between state and annotation.
func TestParsePoolStatus_CapturedSpareIsSkipped(t *testing.T) {
	got, _ := parsePoolStatus("pool1", readCapture(t, "status-LP-t-pool1.txt"))
	for _, v := range got.Vdevs {
		if v.Device == "/dev/sdf1" {
			t.Errorf("the AVAIL spare was counted as a member: %+v", v)
		}
	}
	if !reflect.DeepEqual(got.IdleSpares, []string{"/dev/sdf1"}) {
		t.Errorf("IdleSpares = %v, want [/dev/sdf1]", got.IdleSpares)
	}
}

func TestParsePoolStatus_CapturedSpecialAndDedup(t *testing.T) {
	got, ok := parsePoolStatus("pool3", readCapture(t, "status-special-dedup.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	// zpool prints dedup before special, whatever order they were created in.
	want := []struct {
		device string
		class  Class
	}{
		{"/dev/sdk", ClassData},
		{"/dev/sdl", ClassData},
		{"/dev/sdn", ClassDedup},
		{"/dev/sdm", ClassSpecial},
	}
	if len(got.Vdevs) != len(want) {
		t.Fatalf("got %d vdevs, want %d: %+v", len(got.Vdevs), len(want), got.Vdevs)
	}
	for i, w := range want {
		v := got.Vdevs[i]
		if v.Device != w.device || v.Class != w.class {
			t.Errorf("vdev %d = %s %s, want %s %s", i, v.Device, v.Class, w.device, w.class)
		}
		if v.State != "ONLINE" || v.Read != 0 || v.Write != 0 || v.Cksum != 0 || v.Trim != "untrimmed" || v.Note != "" {
			t.Errorf("vdev %q: %+v, want ONLINE, zero counters, untrimmed", w.device, v)
		}
	}
}

func TestParsePoolStatus_CapturedMirror(t *testing.T) {
	got, ok := parsePoolStatus("pool2", readCapture(t, "status-LP-t-pool2.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if len(got.Vdevs) != 2 {
		t.Fatalf("got %d vdevs, want 2: %+v", len(got.Vdevs), got.Vdevs)
	}
	if got.ErrorsText != "No known data errors" {
		t.Errorf("ErrorsText = %q", got.ErrorsText)
	}
}

// A fresh 25.10 install names it `boot-pool`; the CORE-era `freenas-boot` only
// survives an upgrade. placement.go compares against the monitored pool set
// rather than a hardcoded name, so this is a shape to keep, not a bug to fix.
func TestParsePoolStatus_CapturedBootPool(t *testing.T) {
	got, ok := parsePoolStatus("boot-pool", readCapture(t, "status-LP-t-boot-pool.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if len(got.Vdevs) != 1 || got.Vdevs[0].Device != "/dev/vda3" {
		t.Fatalf("vdevs = %+v, want one /dev/vda3", got.Vdevs)
	}
}

// Every state below was induced on the VM rig (#276): a scrub and a resilver
// caught mid-flight against 3 GiB of real data, a member offlined, a spare
// activated, and a sequential rebuild on the mirror.
func TestParsePoolStatus_CapturedDegraded(t *testing.T) {
	got, ok := parsePoolStatus("pool1", readCapture(t, "status-degraded.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if got.Health != "DEGRADED" {
		t.Errorf("Health = %q, want DEGRADED", got.Health)
	}
	if !contains(got.StatusText, "taken offline by the administrator") {
		t.Errorf("StatusText = %q, want the wrapped paragraph joined", got.StatusText)
	}
	var offline []string
	for _, v := range got.Vdevs {
		if v.State == "OFFLINE" {
			offline = append(offline, v.Device)
		}
	}
	if len(offline) != 1 || offline[0] != "/dev/sdb1" {
		t.Errorf("offline members = %v, want exactly /dev/sdb1", offline)
	}
}

// `spare-0` nests leaves a level deeper than any other layout, and the spare's
// device appears twice — once as the data leaf doing the work, once in `spares`
// as INUSE. Only the first is a member.
func TestParsePoolStatus_CapturedSpareInUse(t *testing.T) {
	got, _ := parsePoolStatus("pool1", readCapture(t, "status-spare-inuse-resilvering.txt"))

	byDevice := map[string]Vdev{}
	for _, v := range got.Vdevs {
		if _, dup := byDevice[v.Device]; dup {
			t.Errorf("%s reported twice — the INUSE spares row was counted as a member", v.Device)
		}
		byDevice[v.Device] = v
	}
	if v, found := byDevice["/dev/sdb1"]; !found || v.State != "OFFLINE" || v.Class != ClassData {
		t.Errorf("the replaced member = %+v, want an OFFLINE data leaf inside spare-0", v)
	}
	if v, found := byDevice["/dev/sdf1"]; !found || v.State != "ONLINE" || v.Class != ClassData {
		t.Errorf("the activated spare = %+v, want an ONLINE data leaf inside spare-0", v)
	}
	// Five leaves under a four-wide raidz2, because the replaced member and
	// its replacement are both present. Core's membership join sees one more
	// device than the pool has members until the next discovery pass.
	if len(got.Vdevs) != 8 {
		t.Errorf("got %d vdevs, want 8 (5 raidz2 mid-replacement, 2 log, 1 cache)", len(got.Vdevs))
	}
	if len(got.IdleSpares) != 0 {
		t.Errorf("IdleSpares = %v, want none: an INUSE spare is working", got.IdleSpares)
	}
}

// A leaf mid-resilver carries two parenthesised groups. The trim column must
// not swallow the state note, nor the note the trim column (#288).
func TestParsePoolStatus_CapturedResilveringLeafCarriesBothAnnotations(t *testing.T) {
	got, _ := parsePoolStatus("pool1", readCapture(t, "status-resilvering.txt"))
	for _, v := range got.Vdevs {
		if v.Device != "/dev/sdf1" {
			continue
		}
		if v.Note != "(resilvering)" || v.Trim != "untrimmed" {
			t.Errorf("resilvering leaf = %+v, want note (resilvering) and trim untrimmed", v)
		}
		return
	}
	t.Error("/dev/sdf1 missing from the resilvering capture")
}

func TestParseScanState_Captured(t *testing.T) {
	cases := map[string][]Kind{
		"status-scrub-in-progress.txt":           {Scrub},
		"status-scrub-finished.txt":              nil,
		"status-resilvering.txt":                 {Resilver},
		"status-spare-inuse-resilvered.txt":      nil,
		"status-initializing.txt":                {Initialize},
		"status-rebuild-finished.txt":            nil,
		"status-degraded.txt":                    nil,
		"status-online-spare-still-attached.txt": nil,
		"status-LP-t-pool2.txt":                  nil,
		"status-trim-active.txt":                 {Trim},
		"status-trim-suspended.txt":              nil,
		"status-trim-completed.txt":              nil,
		// `resilver (mirror-0) in progress` — OpenZFS 2.3 prints no "rebuild in
		// progress" line, so matching only that read a rebuild as a healing
		// resilver and left the Rebuild kind unreachable.
		"status-rebuild.txt": {Rebuild},
	}
	for fixture, want := range cases {
		got := parseScanState(readCapture(t, fixture))
		if len(got) != len(want) {
			t.Errorf("%s: kinds = %v, want %v", fixture, got, want)
			continue
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("%s: kinds = %v, want %v", fixture, got, want)
				break
			}
		}
	}
}

// Two `scan:` lines at once: a finished scrub and a finished rebuild, tracked
// separately because a rebuild is scoped to one vdev. Neither is in progress,
// so neither may register.
func TestParseScanState_CapturedTwoScanLines(t *testing.T) {
	body := readCapture(t, "status-rebuild-finished.txt")
	if n := strings.Count(body, "scan:"); n != 2 {
		t.Fatalf("fixture carries %d scan lines, want 2", n)
	}
	if kinds := parseScanState(body); len(kinds) != 0 {
		t.Errorf("kinds = %v, want none — both scans are finished", kinds)
	}
}

// `zpool offline -f` faults a leaf for real, and ZED activates the hot spare on
// its own — the path a failing drive actually takes, rather than the manual
// replace above.
func TestParsePoolStatus_CapturedFaulted(t *testing.T) {
	got, _ := parsePoolStatus("pool1", readCapture(t, "status-faulted.txt"))
	if got.Health != "DEGRADED" {
		t.Errorf("Health = %q, want DEGRADED", got.Health)
	}
	for _, v := range got.Vdevs {
		if v.Device != "/dev/sdb1" {
			continue
		}
		// Unparenthesised note text and a trim annotation on one line: the
		// note must not swallow the trim column, nor the reverse (#288).
		if v.State != "FAULTED" || v.Note != "external device fault" || v.Trim != "untrimmed" {
			t.Errorf("faulted leaf = %+v", v)
		}
		return
	}
	t.Error("/dev/sdb1 missing from the faulted capture")
}

// Injected corruption, scrubbed three times: the only capture in the tree with
// a non-zero counter, and the only one where zpool abbreviates it.
func TestParsePoolStatus_CapturedErrorCounters(t *testing.T) {
	got, _ := parsePoolStatus("pool2", readCapture(t, "status-checksum-errors.txt"))
	var found bool
	for _, v := range got.Vdevs {
		if v.Device != "/dev/sdj1" {
			continue
		}
		found = true
		if v.Cksum != 3660 {
			t.Errorf("Cksum = %d, want 3660 — zpool printed it as 3.66K", v.Cksum)
		}
		if v.State != "ONLINE" {
			t.Errorf("State = %q, want ONLINE — the errors were repaired", v.State)
		}
	}
	if !found {
		t.Fatal("/dev/sdj1 missing")
	}
	// The `see:` line is a URL, so its colons must read as continuation text
	// rather than starting a new field.
	if !contains(got.StatusText, "unrecoverable error") {
		t.Errorf("StatusText = %q", got.StatusText)
	}
	if contains(got.StatusText, "openzfs.github.io") {
		t.Errorf("the see: URL leaked into StatusText: %q", got.StatusText)
	}
}

// Raidz expansion reports on its own `expand:` line and names the vdev it is
// growing, so the documented "expansion in progress" matched neither (#276).
func TestParseScanState_CapturedExpansion(t *testing.T) {
	kinds := parseScanState(readCapture(t, "status-expanding.txt"))
	if len(kinds) != 1 || kinds[0] != Expand {
		t.Errorf("kinds = %v, want [expand]", kinds)
	}
	if done := parseScanState(readCapture(t, "status-expanded.txt")); len(done) != 0 {
		t.Errorf("finished expansion registered %v, want none", done)
	}
}

// Whole disks, no partition suffix — every other fixture in this directory is
// partitions, and parentDevice has to leave these alone.
func TestParsePoolStatus_CapturedWholeDiskLeaves(t *testing.T) {
	got, _ := parsePoolStatus("pool3", readCapture(t, "status-expanding.txt"))
	want := []string{"/dev/sdk", "/dev/sdl", "/dev/sdm", "/dev/sdn"}
	if len(got.Vdevs) != len(want) {
		t.Fatalf("got %d vdevs, want %d", len(got.Vdevs), len(want))
	}
	for i, device := range want {
		if got.Vdevs[i].Device != device {
			t.Errorf("vdev %d = %q, want %q", i, got.Vdevs[i].Device, device)
		}
	}
}

// NVMe and SD leaves as TrueNAS names them (#277): a namespace partitioned by
// pool.create, a raw namespace, and a hand-partitioned SD card.
func TestParsePoolStatus_CapturedNVMeAndMMC(t *testing.T) {
	cases := map[string][]string{
		"status-nvme-partitioned.txt":   {"/dev/nvme0n1p1", "/dev/nvme1n1p1"},
		"status-nvme-whole.txt":         {"/dev/nvme0n2", "/dev/nvme1n2"},
		"status-mmcblk-partitioned.txt": {"/dev/mmcblk0p1"},
	}
	for file, want := range cases {
		t.Run(file, func(t *testing.T) {
			got, _ := parsePoolStatus("pool", readCapture(t, file))
			if len(got.Vdevs) != len(want) {
				t.Fatalf("got %d vdevs, want %d", len(got.Vdevs), len(want))
			}
			for i, device := range want {
				if got.Vdevs[i].Device != device || got.Vdevs[i].State != "ONLINE" {
					t.Errorf("vdev %d = %q %s, want %q ONLINE", i, got.Vdevs[i].Device, got.Vdevs[i].State, device)
				}
			}
		})
	}
}

func TestParsePoolStatus_CapturedGroups(t *testing.T) {
	cases := map[string]map[string]string{
		"status-LP-t-pool1.txt": {
			"/dev/sda1": "raidz2-0", "/dev/sdd1": "raidz2-0",
			"/dev/sde1": "mirror-1", "/dev/sdg1": "mirror-1",
			"/dev/sdh1": "",
		},
		// spare-0 nests inside raidz2-0 and is not the vdev.
		"status-spare-inuse-resilvered.txt": {
			"/dev/sdb1": "raidz2-0", "/dev/sdf1": "raidz2-0", "/dev/sda1": "raidz2-0",
			"/dev/sde1": "mirror-1", "/dev/sdh1": "",
		},
		"status-LP-t-pool2.txt":    {"/dev/sdi1": "mirror-0", "/dev/sdj1": "mirror-0"},
		"status-special-dedup.txt": {"/dev/sdk": "mirror-0", "/dev/sdn": "", "/dev/sdm": ""},
		// replacing-N nests like spare-N; at top level it replaces a single-disk vdev.
		"status-replacing-nested.txt":    {"/dev/sdk": "mirror-0", "/dev/sdm": "mirror-0", "/dev/sdn": "mirror-0"},
		"status-replacing-top-level.txt": {"/dev/sdk": "mirror-0", "/dev/sdn": "mirror-0", "/dev/sdm": "", "/dev/sdl": ""},
	}
	for file, want := range cases {
		got, _ := parsePoolStatus("p", readCapture(t, file))
		groups := map[string]string{}
		for _, v := range got.Vdevs {
			groups[v.Device] = v.Group
		}
		for device, group := range want {
			if g, ok := groups[device]; !ok || g != group {
				t.Errorf("%s: %s group = %q (present %v), want %q", file, device, g, ok, group)
			}
		}
	}
}
