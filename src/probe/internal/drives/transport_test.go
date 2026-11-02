package drives

import (
	"os"
	"path/filepath"
	"testing"
)

// installSysfsCapture copies a captured /sys/block/<dev> entry from
// test/hostsim/testdata/sysfs under the given kernel name.
func installSysfsCapture(t *testing.T, sysBlock, kind, name string) {
	t.Helper()
	src := filepath.Join("..", "..", "test", "hostsim", "testdata", "sysfs", kind)
	if err := os.CopyFS(filepath.Join(sysBlock, name), os.DirFS(src)); err != nil {
		t.Fatalf("copying sysfs capture %s: %v", kind, err)
	}
}

func TestClassify_Captures(t *testing.T) {
	sysBlock := t.TempDir()
	installSysfsCapture(t, sysBlock, "scsi-virtio", "sda")
	installSysfsCapture(t, sysBlock, "ata-ahci", "sdo")

	for device, want := range map[string]Transport{
		"/dev/sda":     TransportSCSI,
		"/dev/sdo":     TransportATA,
		"/dev/sdz":     TransportUnknown,
		"/dev/nvme0n1": TransportNVMe,
	} {
		if got := classifySys(device, sysBlock); got != want {
			t.Errorf("classify(%s) = %q, want %q", device, got, want)
		}
	}
}

// vendor and vpd_pg89 are separate tells: either alone is ATA.
func TestClassify_EitherTellIsATA(t *testing.T) {
	sysBlock := t.TempDir()
	installSysfsCapture(t, sysBlock, "ata-ahci", "sda")
	installSysfsCapture(t, sysBlock, "ata-ahci", "sdb")
	if err := os.Remove(filepath.Join(sysBlock, "sda", "device", "vpd_pg89")); err != nil {
		t.Fatal(err)
	}
	installSysfsCapture(t, sysBlock, "scsi-virtio", "sdc")
	if err := os.WriteFile(filepath.Join(sysBlock, "sdc", "device", "vpd_pg89"), []byte{0}, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, device := range []string{"/dev/sda", "/dev/sdc"} {
		if got := classifySys(device, sysBlock); got != TransportATA {
			t.Errorf("classify(%s) = %q, want ata", device, got)
		}
	}
}

// A block entry with no vendor attribute (dm-, md) carries no evidence of SCSI,
// and calling it scsi would stop reading a drive we know nothing against.
func TestClassify_NoVendorIsUnknown(t *testing.T) {
	sysBlock := t.TempDir()
	if err := os.MkdirAll(filepath.Join(sysBlock, "dm-0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := classifySys("/dev/dm-0", sysBlock); got != TransportUnknown {
		t.Errorf("classify(dm-0) = %q, want unknown", got)
	}
}

// A DEVICES entry may name a partition (sdc1, a by-id …-part1 link), which has no
// /sys/block entry of its own: classifying it unknown would send smartctl to a SAS disk.
func TestClassify_PartitionTakesItsDisk(t *testing.T) {
	sysBlock := t.TempDir()
	installSysfsCapture(t, sysBlock, "scsi-virtio", "sdc")
	installSysfsCapture(t, sysBlock, "ata-ahci", "sdo")

	dev := t.TempDir()
	if err := os.WriteFile(filepath.Join(dev, "sdc1"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dev, "wwn-0x5000c500deadbeef-part1")
	if err := os.Symlink("sdc1", link); err != nil {
		t.Fatal(err)
	}

	for device, want := range map[string]Transport{
		"/dev/sdc1":      TransportSCSI,
		link:             TransportSCSI,
		"/dev/sdo2":      TransportATA,
		"/dev/nvme0n1p1": TransportNVMe,
		"/dev/sdz1":      TransportUnknown,
	} {
		if got := classifySys(device, sysBlock); got != want {
			t.Errorf("classify(%s) = %q, want %q", device, got, want)
		}
	}
	if got := diskName(link, sysBlock); got != "sdc" {
		t.Errorf("diskName(%s) = %q, want sdc", link, got)
	}
}

// A DEVICES allowlist names drives by /dev/disk/by-id/…; sysfs knows them by
// kernel name, so the link has to be followed first.
func TestClassify_FollowsByIDLink(t *testing.T) {
	sysBlock := t.TempDir()
	installSysfsCapture(t, sysBlock, "scsi-virtio", "sdc")

	dev := t.TempDir()
	if err := os.WriteFile(filepath.Join(dev, "sdc"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	byID := filepath.Join(dev, "disk", "by-id")
	if err := os.MkdirAll(byID, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(byID, "scsi-0QEMU_QEMU_HARDDISK_SERIAL123")
	if err := os.Symlink("../../sdc", link); err != nil {
		t.Fatal(err)
	}

	if got := KernelName(link); got != "sdc" {
		t.Errorf("KernelName = %q, want sdc", got)
	}
	if got := classifySys(link, sysBlock); got != TransportSCSI {
		t.Errorf("classify(by-id link) = %q, want scsi", got)
	}
}

func classifySys(device, sysBlock string) Transport {
	return classifyName(diskName(device, sysBlock), sysBlock)
}
