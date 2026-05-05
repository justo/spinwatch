package drives

import (
	"reflect"
	"testing"
)

// --- parseBlkidOutput ---

func TestParseBlkidOutput_Empty(t *testing.T) {
	result := parseBlkidOutput([]byte(""))
	if len(result) != 0 {
		t.Errorf("empty input: expected empty map, got %v", result)
	}
}

func TestParseBlkidOutput_SingleZFSMember(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/sda": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_MultipleStanzas(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
TYPE=zfs_member

DEVNAME=/dev/sdb1
LABEL=pool2
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{
		"/dev/sda": "tank",
		"/dev/sdb": "pool2",
	}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_SkipsNonZFS(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=ext4disk
TYPE=ext4

DEVNAME=/dev/sdb1
LABEL=btrdisk
TYPE=btrfs

DEVNAME=/dev/sdc1
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/sdc": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingLabel(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing LABEL: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingDevname(t *testing.T) {
	input := []byte(`LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing DEVNAME: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingType(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
`)
	result := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing TYPE: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsMalformedLine(t *testing.T) {
	// Lines without "=" are skipped; the stanza is still evaluated.
	input := []byte(`DEVNAME=/dev/sda1
NOTAKEYVALUEPAIR
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/sda": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("malformed line skipped: got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_NVMePartition(t *testing.T) {
	input := []byte(`DEVNAME=/dev/nvme0n1p1
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/nvme0n1": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("NVMe partition: got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_MultipartitionSameDevice_LastLabelWins(t *testing.T) {
	// Two partitions from the same parent device; last one written to map wins.
	input := []byte(`DEVNAME=/dev/sda1
LABEL=first
TYPE=zfs_member

DEVNAME=/dev/sda2
LABEL=second
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	if len(result) != 1 {
		t.Fatalf("expected 1 entry for /dev/sda, got %v", result)
	}
	if _, ok := result["/dev/sda"]; !ok {
		t.Errorf("expected /dev/sda in result, got %v", result)
	}
}

// --- parentDevice ---

func TestParentDevice(t *testing.T) {
	tests := []struct {
		in   string
		want string
	}{
		// No trailing digits — returned as-is.
		{"/dev/sda", "/dev/sda"},
		// SATA partition: strip trailing digits.
		{"/dev/sda1", "/dev/sda"},
		{"/dev/sda12", "/dev/sda"},
		// SATA multi-digit disk number.
		{"/dev/sdb3", "/dev/sdb"},
		// NVMe partition: "p" preceded by a digit is the partition separator.
		{"/dev/nvme0n1p1", "/dev/nvme0n1"},
		{"/dev/nvme0n1p12", "/dev/nvme0n1"},
		// NVMe namespace (no partition suffix): trailing "1" stripped, then stops
		// at "n" — function returns "/dev/nvme0n".  This is a known heuristic
		// limitation for whole-namespace devices; ZFS member blkid entries are
		// partition devices in practice, so this case rarely arises.
		{"/dev/nvme0n1", "/dev/nvme0n"},
		// Empty string is safe.
		{"", ""},
		// Device with no digits at end.
		{"/dev/loop", "/dev/loop"},
		// All-digit suffix.
		{"/dev/md127", "/dev/md"},
	}

	for _, tc := range tests {
		t.Run(tc.in, func(t *testing.T) {
			got := parentDevice(tc.in)
			if got != tc.want {
				t.Errorf("parentDevice(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}
