// Package preflight verifies once at probe startup that the *host* provides the
// tools the probe depends on — reachable, and at versions it can work with —
// and produces a report the UI can render. See the `internal/preflight/` row in
// src/probe/CLAUDE.md for scope and grading policy.
//
// The failure mode that motivates it: an old-but-working host. #149 made the
// two deployment faults legible as errors, but `zfs mount -j` below OpenZFS
// 2.3.0 does not fail — discovery comes back empty, indistinguishable from a
// host with no pools imported.
package preflight

import (
	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// MinZFS is the floor for `zfs mount -j`: JSON output for the mount table
// landed in OpenZFS 2.3.0, and dataset discovery is built on it.
const MinZFS = "2.3.0"

// Deps are the probe's dependencies on the outside world, all injected as
// functions so the package unit-tests with no host binaries, no privileges and
// no ZFS. A nil getter is treated as "unavailable" rather than panicking.
type Deps struct {
	ZfsVersion          func() ([]byte, error)
	ZpoolVersion        func() ([]byte, error)
	BlkidVersion        func() ([]byte, error)
	HdparmVersion       func() ([]byte, error)
	JournalctlVersion   func() ([]byte, error)
	OpenSeaChestVersion func() ([]byte, error)

	// FanotifySupported attempts a real fanotify_init and returns the raw
	// errno. This is the host's *kernel*, not our container profile — an old
	// kernel or a seccomp policy can refuse fanotify regardless of what we
	// grant ourselves, and only an attempt distinguishes the cases.
	FanotifySupported func() error

	// PathExists checks that the devices named in DEVICES exist on this host.
	PathExists func(path string) bool

	// Devices is the DEVICES allowlist as configured, empty when unset.
	Devices []string
}

func HostDeps(devices []string, fanotifySupported func() error, pathExists func(string) bool) Deps {
	return Deps{
		ZfsVersion:          hostcmd.ZfsVersion,
		ZpoolVersion:        hostcmd.ZpoolVersion,
		BlkidVersion:        hostcmd.BlkidVersion,
		HdparmVersion:       hostcmd.HdparmVersion,
		JournalctlVersion:   hostcmd.JournalctlVersion,
		OpenSeaChestVersion: hostcmd.OpenSeaChestVersion,
		FanotifySupported:   fanotifySupported,
		PathExists:          pathExists,
		Devices:             devices,
	}
}

// Run executes every check and returns the report. It never returns an error: a
// check that cannot run *is* a result, and reporting it is this package's whole
// job.
//
// A check fails only if the probe's core job — knowing which drives exist, what
// pool they're in, and when they wake — is impossible without it. The rest warn:
//
//	zfs / zpool   fail  discovery and pool health are built on them
//	blkid         warn  superseded by disk.query (#231)
//	fanotify      fail  no fanotify means no wake events at all
//	journalctl    warn  loses daemon-wake attribution only
//	hdparm        warn  loses manual force-sleep only
//	openseachest  warn  loses real EPC power-timer readings only (#238)
//	devices       warn  affects only the drives named in DEVICES
func Run(deps Deps) Report {
	checks := []Check{
		versionCheck(versionSpec{
			name: "zfs", floor: MinZFS, critical: true,
			get:   deps.ZfsVersion,
			parse: parseZFSVersion,
			needs: "dataset discovery uses `zfs mount -j`, whose JSON output landed in OpenZFS 2.3.0",
		}),
		versionCheck(versionSpec{
			name: "zpool", floor: MinZFS, critical: true,
			get:   deps.ZpoolVersion,
			parse: parseZFSVersion,
			needs: "pool health and scrub/resilver/trim state come from `zpool status`",
		}),
		presenceCheck(presenceSpec{
			name: "blkid", critical: false,
			get:   deps.BlkidVersion,
			parse: parseBlkidVersion,
			needs: "nothing the probe still reads — pool membership moved to disk.query (#231); the check goes with the binary in #241",
		}),
		presenceCheck(presenceSpec{
			name: "journalctl", critical: false,
			get:   deps.JournalctlVersion,
			parse: parseJournalctlVersion,
			needs: "host-daemon wake attribution (smartd, middlewared, zed, …) reads the journal",
		}),
		presenceCheck(presenceSpec{
			name: "hdparm", critical: false,
			get:   deps.HdparmVersion,
			parse: parseHdparmVersion,
			needs: "manually forcing a drive to standby uses `hdparm -y`",
		}),
		presenceCheck(presenceSpec{
			name: "openseachest", critical: false,
			get:   deps.OpenSeaChestVersion,
			parse: parseOpenSeaChestVersion,
			needs: "reading a drive's real EPC power-timer configuration (#238); without it timers show as unknown",
		}),
		fanotifyCheck(deps),
	}
	if check, configured := devicesCheck(deps); configured {
		checks = append(checks, check)
	}

	report := Report{OK: true, Checks: checks}
	for _, check := range checks {
		if check.Status == StatusFail {
			report.OK = false
		}
	}
	return report
}
