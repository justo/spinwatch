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
			// The head of `openSeaChest_PowerControl --version` on the 25.04.2.6 rig (#282, #486).
			name:  "openSeaChest — the version line, not the copyright year above it",
			parse: parseOpenSeaChestVersion,
			out: "==========================================================================================\n" +
				" openSeaChest_PowerControl - openSeaChest drive utilities - NVMe Enabled\n" +
				" Copyright (c) 2014-2024 Seagate Technology LLC and/or its Affiliates, All Rights Reserved\n" +
				" openSeaChest_PowerControl Version: 3.4.0-6_2_0 X86_64\n" +
				" Build Date: Jun  9 2024\n" +
				"==========================================================================================\n" +
				"Version Info for openSeaChest_PowerControl:\n" +
				"\tUtility Version: 3.4.0\n",
			want: "3.4.0",
		},
		{
			name:  "unparseable banner yields empty, not a wrong version",
			parse: parseZFSVersion,
			out:   "command not understood\n",
			want:  "",
		},
		{
			name:  "empty output",
			parse: parseHdparmVersion,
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
