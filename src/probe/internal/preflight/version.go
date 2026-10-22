package preflight

import (
	"regexp"
	"strings"
)

// Version extractors for the host tools the probe depends on. Each tool prints
// a differently shaped banner, so each gets its own pure function over captured
// output, table-tested against real banners in version_test.go.
//
// They return "" when they cannot find a version, which is deliberately
// distinct from finding an old one: an unparseable banner means compatibility
// cannot be judged, and callers report that as a warn. Refusing to boot because
// a vendor reworded their version string would be the worse failure.

// dottedVersion matches the first dotted-numeric run, which is the version in
// every banner shape below.
var dottedVersion = regexp.MustCompile(`\d+(?:\.\d+)*`)

// parseZFSVersion reads the userland line of `zfs version` / `zpool version`:
//
//	zfs-2.3.2-1
//	zfs-kmod-2.3.2-1
//
// The kmod line is skipped rather than compared: since #147 the probe runs the
// host's own zfs binaries, so userland and module come from one install and
// drift between them is not a failure mode this probe can cause or should
// police.
func parseZFSVersion(out []byte) string {
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(line, "zfs-"); ok {
			if strings.HasPrefix(rest, "kmod-") {
				continue
			}
			return dottedVersion.FindString(rest)
		}
	}
	return ""
}

// parseBlkidVersion reads `blkid -V`, e.g.
// "blkid from util-linux 2.41 (libblkid 2.41.0, 01-Jan-2026)". The libblkid
// version in parentheses is not the release identifier; util-linux's is.
func parseBlkidVersion(out []byte) string {
	return firstVersionAfterMarker(out, "util-linux")
}

// parseHdparmVersion reads `hdparm -V`, e.g. "hdparm v9.65".
func parseHdparmVersion(out []byte) string {
	return firstVersionAfterMarker(out, "hdparm")
}

// parseJournalctlVersion reads `journalctl --version`, whose first line is the
// systemd release, e.g. "systemd 257 (257.2-1)".
func parseJournalctlVersion(out []byte) string {
	return firstVersionAfterMarker(out, "systemd")
}

// parseOpenSeaChestVersion is a best-effort scan for the first dotted-numeric
// run, unanchored.
//
// UNVALIDATED(#282): written when no real banner existed. #270's capture shows
// one ("openSeaChest_PowerControl Version: 3.4.0-6_2_0"), so this can now be
// anchored like the others. Only cosmetic if wrong: a presence check, not a floor.
func parseOpenSeaChestVersion(out []byte) string {
	return dottedVersion.FindString(string(out))
}

// firstVersionAfterMarker anchors on marker rather than on field position, so a
// banner that gains a prefix or an extra column still parses.
func firstVersionAfterMarker(out []byte, marker string) string {
	for _, line := range strings.Split(string(out), "\n") {
		_, rest, found := strings.Cut(line, marker)
		if !found {
			continue
		}
		return dottedVersion.FindString(rest)
	}
	return ""
}
