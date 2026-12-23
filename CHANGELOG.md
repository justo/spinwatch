# Changelog

## 0.1.0 — 2026-12-23

eBPF replaces fanotify as the capture backend. SpinWatch now hooks ZFS file
operations, physical reads and transaction group (TXG) syncs in the kernel. This
adds data fanotify could not provide:

- Metadata-only operations, such as directory walks.
- ARC hits distinguished from reads that reach the disks.
- Delayed writes linked to the TXG flush that wakes a disk, with likely writers.

eBPF capture is also extremely performant, with very little overhead.

**The upgrade permanently deletes process activity and wake causes recorded
before it.** Power history and wake records are kept. See the upgrade notes.

### Features

- Wakes name the program whose read or write reached the disks, including
  directory reads and attribute changes that SpinWatch used to miss. When
  several programs wrote, the wake is credited once and the others are listed
  under **Also wrote**. (#656)
- **Settings → Enhanced tracing** matches writers to the exact ZFS flush that
  woke the disk. It is off by default, needs no restart, and adds overhead on
  all ZFS pools while it is on. (#656)
- The probe no longer mounts `/mnt`. Process details list the datasets accessed.
  File paths are no longer recorded. (#656)
- **System → Capture** shows how completely each pool was watched, including
  gaps. If eBPF can't start, SpinWatch raises **Activity capture unavailable**
  and keeps recording power states and wakes. (#656)
- Events, Timeline and drive details show **During TrueNAS Replication** when a
  replication task was running at the time of a wake. (#656)
- **Timeline**: the tooltip of a merged bar links to each process. **+N more**
  opens the full list. (#730)
- The **Debug** page shows live eBPF capture health in place of raw database
  tables. (#656, #723)
- **Sleep inspection** no longer lists **Recurring unexplained wakes** or
  **Wakes that moved no data**. Neither gave a verdict or a next step. The second
  is also gone from **Drives**. (#737)

### Fixes

- A failed pool status check no longer clears a degraded pool alert, and a
  running TRIM is now detected. (#656)
- **Timeline** no longer counts a pool wake when a drive goes from unreadable
  to active, unless it was seen asleep just before. (#656)
- SpinWatch no longer suggests the spin-down fix for a drive when the fix is
  already active. (#728)
- Back-to-back processes on **Timeline** no longer merge into one bar when one
  starts in the same second another ends. (#728)
- **System Patches** now says that the spin-down fix also stops TrueNAS
  overheating alerts for SATA drives, and that failed self-tests are reported
  only on Sundays. (#729)
- On **Change markers**, **When** now follows the current time until you pick
  one. It kept the time the page was opened, so later markers were saved with the
  wrong time. (#739)

### Security

- Passwords containing spaces or inside quoted shell commands could be stored
  unmasked, or only partly masked, in process and cron command lines. Process
  command lines were visible to anyone signed in to SpinWatch, and database
  backups contained both. More of these forms are now masked, but masking is
  still best effort. (#738)
- A login included in the TrueNAS address, or a malformed API key, could appear in
  connection errors and the probe log, which signed-in users can read. Both are
  now removed. (#738)

### Upgrade notes

- Before upgrading, export a backup. Then paste the updated
  [`infra/docker-compose.yml`](https://github.com/justo/spinwatch/blob/v0.1.0/infra/docker-compose.yml)
  into the app once and reapply any custom settings. (#656)
- The upgrade removes earlier process activity and its hourly totals, the
  causes of earlier wakes, file paths and capture-change markers. (#656)
- Activity on zvols (VM and iSCSI disks) is not attributed. (#656)
- Cron commands already stored, existing backups and old logs are not masked
  again. If one contains a password, change that password. (#738)
- `GET /api/debug` is removed. Checks in `GET /api/inspection` no longer include
  `status`. (#723, #737)

## 0.0.5 — 2026-12-21

A minor release before the eBPF feature: version-change markers, seconds on a
zoomed-in Timeline, and layout fixes.

### Features

- SpinWatch now records when its version changes and lists each change under
  **App version changes** on **Change markers**, with a before/after
  comparison. To show them on the timelines, turn on **App version markers**
  in the Dashboard settings. (#720)

### Fixes

- Zoomed in close on **Timeline**, the cursor label now shows seconds instead
  of staying on the same minute. The zoom badge reads **MAX ZOOM** and no
  longer claims one-minute resolution. (#718)
- Errors and empty-list messages that ran into card borders are now padded.
  (#721)
- Dragging a stat card in **Dashboard settings** no longer makes a scrolled
  panel jump. (#722)

### Upgrade notes

- This release changes the database. To go back to 0.0.4, restore the
  `pre-migrate` backup SpinWatch takes during the upgrade; anything recorded
  after the upgrade is lost. (#720)
- Version history starts after 0.0.5 is installed, so the first marker appears
  at your next version change. (#720)

## 0.0.4 — 2026-12-17

Power lets you go from a month or year of drive history to the wakes and
activity on a single day. This is the last release to use fanotify before
SpinWatch switches to eBPF.

### Features

- On **Power**, select a day in Month or Year view, or pick a custom range
  with **Dates**. Copy the link to reopen the same drive and dates. (#714)
- Connect with a Readonly Admin key for monitoring, or use one Full Admin
  key for both monitoring and managing fixes. With a read-only connection,
  SpinWatch asks for a separate key when you apply a fix. (#715)
- **System Patches** offers the spin-down fix on TrueNAS 27 and shows
  **Fix is active** once SpinWatch confirms it. On newer releases, the card
  tells you which versions have been tested. (#645, #672)
- SpinWatch recognizes TrueNAS 27's TrueSearch indexer and search service
  when they access a pool. (#672)
- The live-updates warning appears only on Dashboard, Power, Timeline and
  Events. (#645)

### Fixes

- The database reset dialog now reminds you to restart SpinWatch in TrueNAS
  after a reset. Until you restart, a drive that stays in the same power
  state can show no reading. (#671)

### Security

- The probe includes Go HTTP fixes for excessive CPU use and a connection
  reuse bug that could expose HTTPS requests to a configured proxy. (#674)

### Upgrade notes

- SpinWatch now connects only to the NAS it runs on. If automatic setup
  fails or you set `PLATFORM_HOST`, use that NAS's IP address and the
  TrueNAS web UI's own port. Bypass any reverse proxy. (#715)
- On TrueNAS 27, use Full Admin when creating a new key to manage fixes.
  Existing System Cron Write keys carried over from 25.10 still work.
  Monitoring alone needs only Readonly Admin. (#672, #715)

## 0.0.3 — 2026-12-07

SpinWatch masks recognized credentials in captured command lines and lets you
browse older wakes by pool. The Dashboard warns when something may be resetting
a drive's idle timer.

### Features

- On Events, filter wakes by pool and select **Load more** to reach older
  history. (#635)
- The Dashboard's **Wake Causes** card shows each cause's latest wake in your
  12- or 24-hour format. **Share** uses all attributed wakes in the selected
  window, and the footer shows total and unattributed wakes. The card counts
  monitored pools only. (#641)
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
  figures and shows how many drives contribute when coverage is incomplete. (#604)
- The timeline detail panel shows the app, container, image and runtime for
  containerized processes. Select the name at the top to open the full
  details. Sleep inspection shows the apps, shares and tasks configured on a
  dataset. (#603, #607)

### Fixes

- Failed page loads offer **Retry**, a failed refresh keeps the last loaded
  data, and failed actions show an error. The alert action is now called
  **Clear**. (#638)
- Obsolete ATA NV-cache power modes now report `UNKNOWN 0x40` or
  `UNKNOWN 0x41` without a known power level. (#640)
- The probe recovers more reliably after a TrueNAS middleware restart. A failed
  read of running jobs is retried after reconnecting, and a failed expiry check
  keeps the last known API key expiry. (#622)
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

- Database backups and exports made before the credentials migration can retain
  unmasked credentials. Remove copies you no longer need. (#609)
- The probe container now reports health. TrueNAS can show a running unhealthy
  probe as **Starting** and the app as **Deploying**. (#634)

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
