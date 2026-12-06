# Changelog

What changed for someone running SpinWatch, one section per versioned release,
newest first. A section is written in a pull request before the release runs —
the Release workflow refuses a version that has no section here, and copies the
section into the GitHub Release. How: [docs/RELEASING.md](docs/RELEASING.md#release-notes).

## 0.0.2 — 2026-11-28

Wakes caused by ZFS itself now get a cause, more TrueNAS services are named,
and the UI shows times in your own time zone.

### Features

- System shows when a probe sensor has stopped or recovered, and warns while one
  is stopped. (#591)
- More TrueNAS services are recognised as the cause of a wake: FTP, SSH and SFTP
  logins (including TrueNAS 27), virtual machines, ZFS event notifications, cron,
  and `zfs`, `zpool` and `midclt` commands. (#593)
- The timeline draws active a step brighter than idle, so the two are easier to
  tell apart. (#599)

### Fixes

- A wake caused by a snapshot, a property change, a dataset being created or
  destroyed, or a scrub used to have no cause. It now shows as the operation, or
  as the new `ZFS metadata sync` cause on Wake Causes when no operation is in
  view. (#592)
- Logs, the header clock and Debug showed UTC and ignored the 12h/24h setting.
  They now use local time and follow the setting; an expanded log row keeps the
  original UTC timestamp alongside. (#598)

## 0.0.1 — 2026-11-26

The first versioned release. SpinWatch records when each hard drive in a TrueNAS
SCALE box spins down and wakes, and names what woke it.

### Features

- A timeline per pool and drive: active, idle, standby and EPC states, each wake,
  the processes doing I/O, scrubs and scheduled tasks on one axis.
- A cause for every wake: the process, file and app or container behind it, or the
  scrub, snapshot, SMART test, host daemon or TrueNAS task when no file was touched.
- A page per drive estimating its power use and the energy standby saved.
- Sleep inspection per pool, before-and-after comparison of a settings change, and
  alerts for drives that never sleep or have stopped sleeping.
- The TrueNAS 25.10 spin-down fix, as steps or applied for you, and putting a drive
  or pool into standby from the UI.
- Supports TrueNAS SCALE 25.04 and 25.10, with 27 ahead of its release.

### Drive database

- 1,225 HDD models with researched data across 115 families, 141 of them complete.
