# TrueNAS / HDD Power-State Context

Generic reference for the hardware-facing behavior SpinWatch depends on. Uses placeholder
identifiers (`nas.example.lan`, `pool1`/`pool2`/`tank`) — no real deployment details.

## Target environment

- **OS:** TrueNAS Scale (25.10+)
- **Access:** SSH to the NAS host (e.g. `nas.example.lan`)
- **Caveat:** TrueNAS has a **read-only root filesystem** and a minimal default toolset —
  don't assume standard Debian tools are present. Flag tool-availability uncertainty rather
  than assuming.
- Pools in examples: `pool1`/`pool2`/`tank` (HDD/SSD), plus the `freenas-boot` NVMe boot pool.

## Key learnings

- TrueNAS 25.10 has a **read-only root filesystem**.
- **Seagate Exos enterprise drives do not support APM.** Spin-down requires EPC state
  management.
- **Auto-migrated cron jobs** from older TrueNAS versions can silently prevent spin-down
  (e.g. SMART tests run without `-n standby`). Check System → Advanced Settings → Cron Jobs
  after any upgrade.
- TrueNAS 25.10 removed the SMART scheduling UI; tasks live in cron now. New SMART tasks
  must use `smartctl -n standby` to skip tests on sleeping drives.
- A system dataset on a spinning pool, or short write intervals, can keep drives awake —
  move the system dataset to the boot pool / SSD.
- `fatrace` requires `CAP_SYS_ADMIN` (or `--privileged`) for fanotify.

## HDD power-state detection

### Primary command

```bash
smartctl -j -n standby -d sat -i /dev/sdX
```

- `-n standby`: exits with code 2 if the drive is in standby/sleep **without** issuing any
  waking command.
- `-d sat`: forces SCSI-ATA Translation passthrough — required inside Docker (SATA drives
  appear as SCSI without it).
- Exit-code bitmask: bit 1 (`0x02`) = `FAILPOWER` = drive spun down. `exitCode & 2 != 0` →
  parked.

**Requires `SYS_RAWIO`** inside Docker. Without it, CHECK POWER MODE returns −1 ("SLEEP")
even for active drives. Production compose uses `privileged: true` (a superset of
`SYS_RAWIO`).

### ATA CHECK POWER MODE states (opcode 0xE5)

| Byte | Name | Tier |
|---|---|---|
| `0xFF` | `ACTIVE or IDLE` | spinning |
| `0x82` | `IDLE_B` | spinning |
| `0x81` | `IDLE_A` | spinning |
| `0x80` | `IDLE` | spinning |
| `0x83` | `IDLE_C` | low_power |
| `0x01` | `STANDBY_Y` | sleep |
| `0x00` | `STANDBY` | sleep |
| cmd fail | `SLEEP` | sleep |

`0x81`–`0x83` are ACS-4 EPC sub-states. APM-only ACS-2 drives only return `0xFF`, `0x80`,
or `0x00`.

### Drive-family behavior

**HGST Deskstar NAS family (APM, ACS-2):**
- APM level set via TrueNAS UI (`hdparm -B`).
- Only three reachable states: active (`0xFF`), idle (`0x80`), standby (`0x00`).
- `low_power` tier is not detectable on these drives.

**Seagate Exos family (EPC only, ACS-4):**
- APM not supported (`hdparm -B` returns "not supported").
- `hdparm -C` returns "unknown" — hdparm's switch table predates ACS-4. Use smartctl only.
- Returns full EPC sub-states; oscillates IDLE_A ↔ IDLE_B at idle before the STANDBY_Z timer
  fires.
- `hdparm -y` (STANDBY IMMEDIATE, opcode 0xE0) forces immediate standby.

### EPC timer configuration

```bash
smartctl -l gplog,0x08 /dev/sdX
```

Shows per-state timer values (100 ms units). Note: `-l epc` is **not** valid — use
`gplog,0x08`.

The probe container ships smartmontools 7.5 (Alpine edge build) — full EPC sub-state
granularity is available regardless of what TrueNAS ships.
