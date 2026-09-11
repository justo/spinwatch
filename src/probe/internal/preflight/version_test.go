package preflight

import "testing"

// Banners captured from the real tools. The parsers exist because every one of
// these has a different shape; the table is the record of which shapes we've
// actually seen.
func TestVersionParsers(t *testing.T) {
	cases := []struct {
		name  string
		parse func([]byte) string
		out   string
		want  string
	}{
		{
			name:  "zfs version — userland line, kmod ignored",
			parse: parseZFSVersion,
			out:   "zfs-2.3.2-1\nzfs-kmod-2.3.2-1\n",
			want:  "2.3.2",
		},
		{
			// The kmod line must never be mistaken for the userland one: on a
			// host mid-upgrade they differ, and we report the userland.
			name:  "zfs version — kmod line first",
			parse: parseZFSVersion,
			out:   "zfs-kmod-2.2.0-1\nzfs-2.3.2-1\n",
			want:  "2.3.2",
		},
		{
			name:  "zfs version — TrueNAS-style suffix",
			parse: parseZFSVersion,
			out:   "zfs-2.3.2-1~truenas\nzfs-kmod-2.3.2-1~truenas\n",
			want:  "2.3.2",
		},
		{
			name:  "zpool version — same shape as zfs",
			parse: parseZFSVersion,
			out:   "zfs-2.4.0\nzfs-kmod-2.4.0\n",
			want:  "2.4.0",
		},
		{
			name:  "blkid — util-linux version, not libblkid",
			parse: parseBlkidVersion,
			out:   "blkid from util-linux 2.41 (libblkid 2.41.0, 01-Jan-2026)\n",
			want:  "2.41",
		},
		{
			name:  "hdparm",
			parse: parseHdparmVersion,
			out:   "hdparm v9.65\n",
			want:  "9.65",
		},
		{
			name:  "journalctl — systemd release",
			parse: parseJournalctlVersion,
			out:   "systemd 257 (257.2-1)\n+PAM +AUDIT +SELINUX\n",
			want:  "257",
		},
		{
			name:  "openSeaChest — unanchored scan for the first dotted version",
			parse: parseOpenSeaChestVersion,
			out:   "openSeaChest_PowerControl Version: 4.10.0\n",
			want:  "4.10.0",
		},
		{
			name:  "unparseable banner yields empty, not a wrong version",
			parse: parseZFSVersion,
			out:   "command not understood\n",
			want:  "",
		},
		{
			name:  "empty output",
			parse: parseBlkidVersion,
			out:   "",
			want:  "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.parse([]byte(tc.out)); got != tc.want {
				t.Errorf("parsed %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"2.3.2", "2.3.0", 1},
		{"2.3.0", "2.3.2", -1},
		{"2.3.0", "2.3.0", 0},
		// A tool printing "2.3" must satisfy a ">= 2.3.0" floor — missing
		// components are zero, not "unknown, assume lower".
		{"2.3", "2.3.0", 0},
		{"2.3.0", "2.3", 0},
		{"2.10.0", "2.9.0", 1}, // numeric, not lexical
		{"10.0", "9.9", 1},
		{"7.5", "7.5", 0},
		{"7.4", "7.5", -1},
		{"257", "7.5", 1},
		{"", "2.3.0", -1},
	}
	for _, tc := range cases {
		if got := compareVersions(tc.a, tc.b); got != tc.want {
			t.Errorf("compareVersions(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestAtLeast(t *testing.T) {
	if !atLeast("2.3.2", MinZFS) {
		t.Error("2.3.2 should satisfy the zfs floor")
	}
	if atLeast("2.2.99", MinZFS) {
		t.Error("2.2.99 must not satisfy a 2.3.0 floor")
	}
}
