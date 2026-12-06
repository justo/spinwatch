# Changelog

What changed for someone running SpinWatch, one section per versioned release,
newest first. A section is written in a pull request before the release runs —
the Release workflow refuses a version that has no section here, and copies the
section into the GitHub Release. How: [docs/RELEASING.md](docs/RELEASING.md#release-notes).

## 0.0.3 — 2026-12-06

SpinWatch masks recognized credentials in captured command lines and lets you
browse older wakes by pool. The Dashboard warns when something may be resetting
a drive's idle timer.

### Features

- On Events, filter wakes by pool and select **Load more** to reach older
  history. (#635)
- When a drive stays spinning past its HDD Standby time without platter I/O,
  the Dashboard flags possible idle timer resets. The warning links to Sleep
  inspection and, where it applies, the spin-down patch. (#633)
- **Settings → Diagnostics** lets you choose, preview and download a report.
  The default uses labels in place of system identifiers and leaves out command
  lines and raw log text. Check the preview before sharing a report with
  **Real names** enabled. (#601)
- Open the Dashboard gear to choose and reorder cards, including **Live power**
  and **Power saved**, and set which pools and tracks to show. Dashboard
  settings follow you between browsers and are separate from Timeline
  settings. (#606, #612)
- The Power page separates totals for monitored hard drives from per-drive
  figures and shows how many drives contribute to each power total. (#604)
- The timeline detail panel shows the app, container, image and runtime for
  containerized processes. Select the name at the top to open the full
  details. Find the apps, shares and tasks configured on a dataset in Sleep
  inspection. (#603, #607)

### Fixes

- Failed page loads offer **Retry**, a failed refresh keeps the last loaded
  data, and failed actions show an error. The alert action is now called
  **Clear**. (#638)
- Obsolete ATA NV-cache power modes now report `UNKNOWN 0x40` or
  `UNKNOWN 0x41` without a known power level. (#640)
- The probe recovers more reliably after a TrueNAS middleware restart. A failed
  expiry check keeps the last known API key expiry. (#622)
- Panning keeps the selected zoom preset. Hovering or focusing a timeline
  marker brings it in front of overlapping markers. (#606, #607)
- When a drive refuses a standby request, SpinWatch shows the reason returned
  by the probe for supported refusals. (#607)

### Security

- SpinWatch now masks recognized credentials in captured process command lines,
  TrueNAS cron commands and existing database records. Previously, credentials
  in those commands could be visible to anyone with access to the relevant
  SpinWatch pages, database backups or exports. Process entries that differed
  only by a masked credential are merged. (#609)

### Drive database

- Recognizes Toshiba E300, Toshiba N300 Pro and additional Seagate Medalist
  drives. Researched coverage remains at 1,225 models across 115 families. (#611)

### Upgrade notes

- The upgrade automatically backs up and migrates the database. To return to
  0.0.2, restore the pre-upgrade backup. This discards activity recorded since
  the upgrade and can restore unmasked credentials. (#606, #609, #635)
  [Rollback steps](https://github.com/justo/spinwatch/blob/a0f8dfbf522944f601f90b97ea1b93bd95bbddca/docs/RELEASING.md#rolling-back)
- The pre-upgrade backup and earlier backups and exports can contain unmasked
  credentials. Keep the rollback backup until you've verified the upgrade,
  then remove copies you no longer need. (#609)
- The probe container now reports Docker health. TrueNAS can show an unhealthy
  probe as **Starting** and the app as **Deploying** while the container is still
  running. The restart policy acts on container exit. (#634)

### Probe monitoring and reliability

- SpinWatch can now identify directory browsing and scans that wake a drive.
  Directory counts appear on Events, the timeline and process views. (#621)
- An unreadable pool keeps its last known health and maintenance history, so a
  missed read no longer clears a degraded-pool alert. Pool status still responds
  when a host command hangs, and the probe avoids queuing more status commands
  for that pool. (#621)
- On shutdown, the probe gives in-flight requests time to finish. Disk I/O
  statistics are available in probe diagnostic mode. (#621)
- Update core and probe together. If you update the images separately, update
  core first. An older core can count directory listings as writes. It can also
  raise a false critical alert for a pool the probe could not read. (#621)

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
