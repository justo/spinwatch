package preflight

import (
	"regexp"
	"strconv"
	"strings"
)

// Version parsing for the host tools the probe depends on. Each tool prints a
// different banner shape, so each gets its own extractor; all of them are pure
// functions over captured output and are table-tested in version_test.go
// against real banners.
//
// Extractors return "" when they cannot find a version. That is deliberately
// distinct from "found an old version": an unparseable banner means we cannot
// judge compatibility, which is reported as a warn rather than a hard fail —
// refusing to boot because a vendor reworded their version string would be a
// worse failure than running against an untested version.

// dottedVersion matches the first dotted-numeric run in a string, which is the
// version in every banner shape below.
var dottedVersion = regexp.MustCompile(`\d+(?:\.\d+)*`)

// parseZFSVersion reads the userland version from `zfs version` / `zpool
// version`, whose output is two lines:
//
//	zfs-2.3.2-1
//	zfs-kmod-2.3.2-1
//
// Only the first line (the userland) is returned. The kmod line is not compared
// against it: since #147 the probe runs the *host's* zfs binaries, so userland
// and module come from the same install and drift between them is no longer a
// failure mode this probe can cause or should police.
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

// parseSmartctlVersion reads `smartctl --version`:
//
//	smartctl 7.5 2025-04-30 r5714 [x86_64-linux-6.12.0] (local build)
func parseSmartctlVersion(out []byte) string {
	return firstLineVersionAfter(out, "smartctl")
}

// parseBlkidVersion reads `blkid -V`:
//
//	blkid from util-linux 2.41 (libblkid 2.41.0, 01-Jan-2026)
//
// The libblkid version in parentheses is deliberately not used — util-linux's
// own version is the one that identifies the release.
func parseBlkidVersion(out []byte) string {
	return firstLineVersionAfter(out, "util-linux")
}

// parseHdparmVersion reads `hdparm -V`:
//
//	hdparm v9.65
func parseHdparmVersion(out []byte) string {
	return firstLineVersionAfter(out, "hdparm")
}

// parseJournalctlVersion reads `journalctl --version`, whose first line is the
// systemd release:
//
//	systemd 257 (257.2-1)
func parseJournalctlVersion(out []byte) string {
	return firstLineVersionAfter(out, "systemd")
}

// firstLineVersionAfter finds the first line containing marker and returns the
// first dotted-numeric run after it. Anchoring on the marker rather than on
// field position survives banners that gain a prefix or an extra column.
func firstLineVersionAfter(out []byte, marker string) string {
	for _, line := range strings.Split(string(out), "\n") {
		_, rest, found := strings.Cut(line, marker)
		if !found {
			continue
		}
		return dottedVersion.FindString(rest)
	}
	return ""
}

// compareVersions orders two dotted-numeric versions, returning -1, 0 or 1 for
// a < b, a == b, a > b. Missing components count as zero, so "2.3" == "2.3.0"
// — tools are inconsistent about printing a trailing zero and a floor of
// ">= 2.3.0" must not reject a host reporting "2.3".
//
// Non-numeric trailing junk is already stripped by the extractors above; any
// component that still fails to parse is treated as zero rather than erroring,
// keeping this total.
func compareVersions(a, b string) int {
	as, bs := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < max(len(as), len(bs)); i++ {
		av, bv := component(as, i), component(bs, i)
		if av != bv {
			if av < bv {
				return -1
			}
			return 1
		}
	}
	return 0
}

func component(parts []string, i int) int {
	if i >= len(parts) {
		return 0
	}
	n, err := strconv.Atoi(parts[i])
	if err != nil {
		return 0
	}
	return n
}

// atLeast reports whether got is a version >= floor. An empty got (unparseable
// banner) is not a judgement this function can make — callers must handle that
// case before asking.
func atLeast(got, floor string) bool {
	return compareVersions(got, floor) >= 0
}
