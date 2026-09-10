package samplers

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, root, group, name, body string) {
	t.Helper()
	dir := filepath.Join(root, group)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

const goodHeader = `#!/usr/bin/env bash
# SAMPLER: openSeaChest EPC settings
# ISSUE: 270
# WAKES-DRIVES: no
# WHY: the parser has never seen real output.
set -eu
echo hi
`

func TestDiscover(t *testing.T) {
	root := t.TempDir()
	write(t, root, Pending, "epc-timers.sh", goodHeader)
	write(t, root, Kept, "pool-topology.sh", strings.Replace(goodHeader, "WAKES-DRIVES: no", "WAKES-DRIVES: yes", 1))
	write(t, root, Pending, "notes.txt", "not a sampler")

	found, err := Discover(root)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(found) != 2 {
		t.Fatalf("got %d samplers, want 2: %+v", len(found), found)
	}
	// Kept sorts before pending, and each group is sorted by id.
	if found[0].ID != "pool-topology" || found[0].Group != Kept {
		t.Errorf("first = %s/%s, want kept/pool-topology", found[0].Group, found[0].ID)
	}
	if !found[0].WakesDrives {
		t.Error("WAKES-DRIVES: yes must parse as true")
	}
	epc := found[1]
	if epc.ID != "epc-timers" || epc.Issue != 270 || epc.WakesDrives {
		t.Errorf("epc = %+v, want id=epc-timers issue=270 wakes=false", epc)
	}
	if epc.Title != "openSeaChest EPC settings" {
		t.Errorf("title = %q", epc.Title)
	}
}

func TestDiscover_MissingRootIsNotAnError(t *testing.T) {
	found, err := Discover(filepath.Join(t.TempDir(), "absent"))
	if err != nil || len(found) != 0 {
		t.Errorf("Discover on an absent root = (%v, %v), want (empty, nil)", found, err)
	}
}

// A header typo must fail loudly. A sampler that silently vanishes from the
// page is indistinguishable from one nobody wrote — the exact failure the
// mechanism exists to prevent.
func TestDiscover_RejectsMalformedHeaders(t *testing.T) {
	cases := map[string]string{
		"no title":        "#!/bin/bash\n# ISSUE: 3\n# WAKES-DRIVES: no\n",
		"no issue":        "#!/bin/bash\n# SAMPLER: x\n# WAKES-DRIVES: no\n",
		"no wakes-drives": "#!/bin/bash\n# SAMPLER: x\n# ISSUE: 3\n",
		"issue not a number": "#!/bin/bash\n# SAMPLER: x\n# ISSUE: soon\n" +
			"# WAKES-DRIVES: no\n",
		"issue zero":  "#!/bin/bash\n# SAMPLER: x\n# ISSUE: 0\n# WAKES-DRIVES: no\n",
		"wakes maybe": "#!/bin/bash\n# SAMPLER: x\n# ISSUE: 3\n# WAKES-DRIVES: maybe\n",
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, Pending, "broken.sh", body)
			if _, err := Discover(root); err == nil {
				t.Error("expected an error")
			}
		})
	}
}

func TestDiscover_RejectsBadID(t *testing.T) {
	root := t.TempDir()
	write(t, root, Pending, "Not_Valid.sh", goodHeader)
	if _, err := Discover(root); err == nil {
		t.Error("an id outside the pattern must fail discovery, not be skipped")
	}
}

// The header stops at the first line of script, so a `# ISSUE:` in the body
// cannot redefine what the page shows.
func TestParse_HeaderStopsAtFirstCode(t *testing.T) {
	root := t.TempDir()
	write(t, root, Pending, "epc.sh", goodHeader+"# ISSUE: 999\n# WAKES-DRIVES: yes\n")

	found, err := Discover(root)
	if err != nil {
		t.Fatal(err)
	}
	if found[0].Issue != 270 || found[0].WakesDrives {
		t.Errorf("body comments changed the header: %+v", found[0])
	}
}

func TestValidID(t *testing.T) {
	for _, ok := range []string{"a", "epc-timers", "zfs-2-3"} {
		if !ValidID(ok) {
			t.Errorf("%q should be valid", ok)
		}
	}
	for _, bad := range []string{"", "-lead", "Upper", "with space", "dot.sh", "../escape", "a/b", strings.Repeat("x", 65)} {
		if ValidID(bad) {
			t.Errorf("%q must be rejected", bad)
		}
	}
}
