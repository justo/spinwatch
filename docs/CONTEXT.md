# TrueNAS NAS — Hardware Context

## The machine

- **Host:** `freenas.menking.dev`
- **OS:** TrueNAS Scale 25.10.3
- **CPU:** Older Intel Celeron
- **SSH:** available
- **Note:** Read-only root filesystem, minimal default toolset — don't assume standard Debian tools are present.

### Disk layout

| Device | Model | Pool | Type | Size |
|---|---|---|---|---|
| `sda` | HGST HDN726040ALE614 | `artemis` | HDD | ~3.64 TiB |
| `sdb` | HGST HDN724040ALE640 | `artemis` | HDD | ~3.64 TiB |
| `sdc` | — | `orpheus` | SSD | ~119 GiB |
| `sdd` | ST18000NT001-3NF101 | `tank` | HDD | ~16.37 TiB |
| `sde` | ST18000NT001-3NF101 | `tank` | HDD | ~16.37 TiB |
| `sdf` | HGST HDN724040ALE640 | `artemis` | HDD | ~3.64 TiB |
| `nvme0n1` | — | `freenas-boot` | NVMe | ~232.89 GiB |

`sdc` is the SSD (rotational=0). `/sys/block/*/queue/rotational` is authoritative for type detection.

### Pools

| Pool | Purpose | Notes |
|---|---|---|
| `freenas-boot` | OS boot | NVMe, always on |
| `orpheus` | Apps | Single SSD — **no redundancy**; backed up to artemis daily at 3:15am |
| `artemis` | Bulk storage | 3× HGST HDDs, spin-down target |
| `tank` | Bulk storage | 2× Seagate Exos HDDs, spin-down target |

---

## Spin-down setup (completed)

Goal: get all 5 spinning HDDs to park when idle. Baseline ~95W. All drives confirmed reaching STANDBY.

What was required:
- Moved app data (`nextcloud`, `syncthing`, `home-assistant`) from `tank` to `orpheus`
- Moved system dataset from `tank` to `freenas-boot` NVMe — eliminated the 5–10s write interval keeping drives awake
- Disabled two auto-migrated SMART cron jobs (TrueNAS 25.10 upgrade created them; they ran `midclt call disk.smart_test` unconditionally without `-n standby`)
- APM level 1 set on HGST drives via TrueNAS UI; Seagate Exos rely on EPC timers (APM not supported)

---

## Key learnings

- TrueNAS 25.10 has a **read-only root filesystem**. Flag tool availability uncertainty rather than assuming.
- **Seagate Exos enterprise drives do not support APM.** Spin-down requires EPC state management.
- **Auto-migrated cron jobs** from older TrueNAS versions can silently prevent spin-down. Check System → Advanced Settings → Cron Jobs after any upgrade.
- TrueNAS 25.10 removed the SMART scheduling UI; tasks live in cron now. New SMART tasks must use `smartctl -n standby` to skip tests on sleeping drives.
- `fatrace` requires `CAP_SYS_ADMIN` (or `--privileged`) for fanotify.

---

## HDD Power State Detection

### Primary command

```bash
smartctl -j -n standby -d sat -i /dev/sdX
```

- `-n standby`: exits with code 2 if drive is in standby/sleep without issuing any waking command
- `-d sat`: forces SCSI-ATA Translation passthrough — required inside Docker (SATA drives appear as SCSI without it)
- Exit code bitmask: bit 1 (`0x02`) = `FAILPOWER` = drive spun down. `exitCode & 2 != 0` → parked.

**Requires `SYS_RAWIO` capability** inside Docker. Without it, CHECK POWER MODE returns −1 ("SLEEP") even for active drives. Production compose uses `privileged: true` (superset of `SYS_RAWIO`).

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

`0x81`–`0x83` are ACS-4 EPC sub-states. HGST Deskstars (ACS-2) only return `0xFF`, `0x80`, or `0x00`.

### Drive-specific behaviour

**HGST Deskstar NAS (`sda`, `sdb`, `sdf`) — APM, ACS-2:**
- APM level 1 set via TrueNAS UI
- Only three states: active (`0xFF`), idle (`0x80`), standby (`0x00`)
- `low_power` tier not detectable on these drives

**Seagate Exos ST18000NT001 (`sdd`, `sde`) — EPC only, ACS-4:**
- APM not supported (`hdparm -B` returns "not supported")
- `hdparm -C` returns "unknown" — hdparm's switch table predates ACS-4. Use smartctl only.
- Returns full EPC sub-states; oscillates IDLE_A ↔ IDLE_B at idle before STANDBY_Z timer fires
- `hdparm -y` (STANDBY IMMEDIATE, opcode 0xE0) works to force immediate standby

### EPC timer configuration

```bash
smartctl -l gplog,0x08 /dev/sdX
```

Shows per-state timer values (100ms units). Note: `-l epc` is NOT valid — must use `gplog,0x08`.

### Confirmed live readings (smctl 7.5 in Docker, 2026-04-27)

| Device | Reading |
|---|---|
| `/dev/sda` | `ACTIVE or IDLE` (0xFF) ✓ |
| `/dev/sdb` | `ACTIVE or IDLE` (0xFF) ✓ |
| `/dev/sdd` | `IDLE_A` (0x81) ✓ — live EPC sub-state |
| `/dev/sde` | `IDLE_A` (0x81) ✓ — live EPC sub-state |
| `/dev/sdf` | `ACTIVE or IDLE` (0xFF) ✓ |

The probe container ships smctl 7.5 (Alpine edge build) — full EPC sub-state granularity is available regardless of what TrueNAS ships.
