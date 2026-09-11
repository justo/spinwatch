package hostcmd

import (
	"context"
	"os/exec"
)

// Version probes for internal/preflight's startup compatibility checks. Each
// prints a banner and exits without touching a device — note `blkid -V` rather
// than plain blkid, which raw-probes every block device and must stay off the
// startup path. smartctl has none: it is bundled and pinned by our Dockerfile,
// so preflight does not check it.
//
// Output is combined because these tools disagree about whether a version
// banner is stdout or stderr. Parsing lives in preflight, where it is
// table-tested against captured output. ErrHostBinaryNotFound is a legitimate,
// non-fatal answer for the graded-warn tools.

func zfsVersionCmd(ctx context.Context) *exec.Cmd    { return hostCommand(ctx, "zfs", "version") }
func zpoolVersionCmd(ctx context.Context) *exec.Cmd  { return hostCommand(ctx, "zpool", "version") }
func blkidVersionCmd(ctx context.Context) *exec.Cmd  { return hostCommand(ctx, "blkid", "-V") }
func hdparmVersionCmd(ctx context.Context) *exec.Cmd { return hostCommand(ctx, "hdparm", "-V") }
func journalctlVersionCmd(ctx context.Context) *exec.Cmd {
	return hostCommand(ctx, "journalctl", "--version")
}
func openSeaChestVersionCmd(ctx context.Context) *exec.Cmd {
	return hostCommand(ctx, "openSeaChest_PowerControl", "--version")
}

// runVersion bounds the probe so a host tool that hangs on --version cannot
// stall startup before preflight reports anything.
func runVersion(name string, build func(context.Context) *exec.Cmd) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeoutVersion)
	defer cancel()
	return runHostCombined(ctx, name, build(ctx))
}

func ZfsVersion() ([]byte, error) { return runVersion("zfs", zfsVersionCmd) }

func ZpoolVersion() ([]byte, error) { return runVersion("zpool", zpoolVersionCmd) }

func BlkidVersion() ([]byte, error) { return runVersion("blkid", blkidVersionCmd) }

func HdparmVersion() ([]byte, error) { return runVersion("hdparm", hdparmVersionCmd) }

func JournalctlVersion() ([]byte, error) { return runVersion("journalctl", journalctlVersionCmd) }

func OpenSeaChestVersion() ([]byte, error) {
	return runVersion("openSeaChest_PowerControl", openSeaChestVersionCmd)
}
