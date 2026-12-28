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
- **A drive's standby configuration cannot be verified by reading it back** — the legacy
  ATA timer has no read command at all, and EPC may or may not reflect it depending on
  firmware. Observed behaviour is the only sound verdict. See *Reading a timer back tells
  you very little* below before building anything on drive power configuration.
- **Auto-migrated cron jobs** from older TrueNAS versions can silently prevent spin-down
  (e.g. SMART tests run without `-n standby`). Check System → Advanced Settings → Cron Jobs
  after any upgrade.
- TrueNAS 25.10 removed the SMART scheduling UI; tasks live in cron now. New SMART tasks
  must use `smartctl -n standby` to skip tests on sleeping drives.
- A system dataset on a spinning pool, or short write intervals, can keep drives awake —
  move the system dataset to the boot pool / SSD.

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
even for active drives. Production compose adds it with `cap_add`.

### ATA CHECK POWER MODE states (opcode 0xE5)

| Byte | Name | Tier |
|---|---|---|
| `0xFF` | `ACTIVE or IDLE` | spinning |
| `0x82` | `IDLE_B` | spinning |
| `0x81` | `IDLE_A` | spinning |
| `0x80` | `IDLE` | spinning |
| `0x83` | `IDLE_C` | low_power |
| `0x01` | `STANDBY_Y` | low_power |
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

What the probe actually uses (`src/probe/internal/drives/epc.go`):

```bash
openSeaChest_PowerControl -d /dev/sgN --showEPCSettings
```

Returns Current / Default / Saved timers per state in 100 ms units. Already on the
TrueNAS host, so no new image dependency. `smartctl -l gplog,0x08` reads the same ACS-4
Power Conditions log as hex descriptors and is a usable second opinion; `-l epc` is not a
valid flag.

The probe container ships smartmontools 7.5 (Alpine 3.24; the build fails if the version moves) — full EPC sub-state
granularity is available regardless of what TrueNAS ships.

#### Reading a timer back tells you very little

Established on live hardware and from the ATA spec. Treat all of this as settled and do
not design a feature that contradicts it:

- **The legacy ATA standby timer cannot be read back at all.** It is set via the
  IDLE/STANDBY sector-count operand and ATA defines no read command. IDENTIFY word 49
  bit 13 reports *support*, not *setting*. So "is a standby timer configured?" is
  permanently unanswerable from the drive.
- **`hdparm -S` and EPC are different mechanisms.** Some firmware mirrors the legacy
  timer into EPC Standby Z; some does not. Both were observed on the same system — one
  drive configured at 30 minutes reads `standby_z = 1800000 ms`, another accepts
  `hdparm -S 241` without error and keeps every EPC timer at zero while very likely
  spinning down correctly.
- **A zero EPC timer does not mean "not configured."** It cannot be distinguished from
  "not exposed."
- **TrueNAS never writes EPC.** `power_management_linux.py` calls `hdparm -S` and
  `hdparm -B` only — on the `system.ready` event and on `disk.update` when the value
  changes. Nothing reapplies them, so a bus reset or hot-plug silently drops the timer
  until the next reboot.
- **A rejected `hdparm` is invisible.** Both calls pass `check=False`, and `hdparm -S` is
  deferred 60 seconds behind an `asyncio.sleep`. A drive that refuses the command logs
  nothing anywhere on the system, and any verification inside that window reads a drive
  that has not been written to yet.

**Consequence for any feature:** a drive's observed power-state history is the only
trustworthy verdict on whether it sleeps. Configured *intent* read from middleware
(`disk.query` → `hddstandby`, e.g. `ALWAYS ON`) is quotable as intent. A timer register
read from the drive is neither a verdict nor evidence of one.

Whether an EPC timer can be **written** directly, and honoured, is the one open question
— see #296. Every test so far wrote the legacy timer and read the EPC table.

#### `STANDBY_Y` is low power, not sleep

Every drive database entry that defines `STANDBY_Y` has the spindle turning at reduced
RPM (Hitachi, HGST and WD Ultrastar-lineage datasheets). Seagate's PowerChoice paper
(TP608) says the same of its SAS drives, and its SATA manuals mark the state reserved. So
the default tier is `low_power` (#761). Toshiba's MG08-D, MG09, MG10, MG10-D and MN10
manuals don't mention it. If a drive does stop its motor there, we under-count its sleep
until it gets a database entry.
