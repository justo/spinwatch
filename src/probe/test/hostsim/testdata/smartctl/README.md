# smartctl: `smartctl --json --nocheck=standby --device=<type> --info <dev>`

Captured from the probe's own smartctl (bundled, 7.5 r5714), run inside the probe
container on the VM rig, 2026-10-22, against TrueNAS 27.0.0-RC.1. 25.10.7 gave the same documents apart
from `local_time` and the kernel banner. Unedited output.

| File | Disk | Shape it pins |
|---|---|---|
| `info-sat-on-scsi-disk.json` | QEMU `scsi-hd` (a SCSI target, as SAS is), forced `--device=sat` | `power_mode {ata_value: -1, name: "SLEEP"}`, exit 2, no serial: a **failed** CHECK POWER MODE, reported as SLEEP (#355) |
| `info-sat-on-ata-disk.json` | QEMU `ide-hd` on AHCI (libata) | `power_mode {ata_value: 255, name: "ACTIVE or IDLE"}`, serial present |
| `info-satauto-on-scsi-disk.json` | the SCSI disk, `--device=sat,auto` | SCSI path: no `power_mode` at all (7.5 emits it for ATA only), serial present, exit 0 |

A rig capture pins shape, never a value: QEMU answers "active" to CHECK POWER MODE
whatever happens, so no standby shape exists here. Real SAS power states are owed
by #355.
