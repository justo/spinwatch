# sysfs: `/sys/block/<dev>/device/{vendor,model,vpd_pg89}`

What the probe's transport classification reads (#356). Captured 2026-10-22 from the
VM rig, byte-identical on TrueNAS 25.10.7 and 27.0.0-RC.1, with `od -An -tx1 -v` and
written back byte for byte. Each directory stands in for one `/sys/block/<dev>` entry.

| Directory | Captured from | Shape it pins |
|---|---|---|
| `scsi-virtio/` | a QEMU `scsi-hd` on virtio-scsi (`sda`) | vendor `QEMU` space-padded to 8; **no `vpd_pg89`** |
| `ata-ahci/` | a QEMU `ide-hd` on AHCI, attached through libata (`sdo`) | vendor `ATA` space-padded to 8; `vpd_pg89` present (libata's SATL synthesises it) |

The rig has no real SAS drive and no HBA, so neither directory is evidence about one:
SATA behind an HBA's firmware SATL is owed by the array (`docs/CAPTURE-REQUESTS.md`).
