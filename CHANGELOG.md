# Changelog

## 0.2.0 — 2026-12-29

This release adds a **Drive models** page, time ranges for **Processes** and **Events**, and a reorganized **Settings** page. SpinWatch's dataset checks now wait for active drives instead of waking sleeping ones, and each drive keeps its own history after a reboot.

### Features

- The new **Drive models** page shows what SpinWatch knows about each drive model in your NAS: its power levels, watts in each one and what sleep saves. Assumed values are marked. The drive popover on the Dashboard and Timeline is shorter and links to it. (#758, #774)
- **Processes** and **Events** now have the same time range picker as **Power**: last 24 hours, month, year, all time or custom dates. **Processes** totals cover the range you pick. Copy the link to reopen the same range. (#767)
- **Settings** is grouped into Monitoring, Attribution, Data, TrueNAS, Account and Diagnostics. A changes panel lists unsaved edits from every section, and one **Save** applies them all. **Pool activity** is now called **I/O history**. (#741, #770)
- **Sleep inspection** now tells you when a drive's Advanced Power Management level may be putting it in standby before the **HDD Standby** time you set, and which level to try instead. (#763)
- SpinWatch has a new wordmark and typography, and small text is easier to read. Fonts now come from the app itself, so it looks the same without internet access and no longer contacts Google. (#766, #768)

### Fixes

- SpinWatch no longer wakes sleeping drives to check dataset access-time settings or find which shares, apps and tasks use each dataset. It now waits until the drives are active. (#765)
- Each drive keeps its own readings, wakes and HDD Standby changes after a reboot, even if its device name changes. SpinWatch now matches drives by serial number from the start. (#755)
- Event, read and write totals on **Processes** now cover all the history SpinWatch has kept. They used to stop at the last 7 days by default. (#767)
- **Enhanced tracing** now stays on through heavy writes, and after a pool is destroyed and recreated with the same name. (#771)
- Recent activity is no longer discarded when the CPU is very busy. SpinWatch used to mistake the delay for a clock change. (#771)
- If the probe is killed with **Enhanced tracing** on, it now removes its leftover kernel probes the next time it starts. They used to slow ZFS slightly until a reboot. (#771)
- Alert checks no longer slow the server down on systems with many drives and a long history. (#756)
- **Timeline** now labels reduced-speed states `LOW POWER`. Standby Y used to show as `IDLE_C`. (#764)

### Drive database

- Standby Y now counts as low power on every model, because the disk is still spinning at reduced speed. Models without their own entry for it used to count as asleep, which overstated their sleep time and logged a wake when they returned to full speed. (#764)

### Upgrade notes

- This release changes the database. To go back to 0.1.1, restore the `pre-migrate` backup SpinWatch takes during the upgrade; anything recorded after the upgrade is lost. (#756, #767)
- Sleep time can drop on drives affected by the Standby Y change, because SpinWatch reclassifies their past readings. If Standby Y is the deepest state a drive reaches, it now counts as never sleeping and can raise an alert. Wakes already logged stay in history. (#764)
- History recorded under the wrong drive before this release is not corrected. (#755)
- In **Sleep inspection**, access-time settings and configured tasks now update only while the drives are active, so they can show as waiting. (#765)

## 0.1.1 — 2026-12-27

This patch corrects power estimates, prevents false wakes on seven Ultrastar models and speeds up long **Timeline** views.

### Features

- **Sleep inspection** shows which drives repeatedly report standby earlier than the **HDD Standby** setting in TrueNAS and how long they were idle. (#752)
- With **Enhanced tracing** on, **Sleep inspection** counts wakes that followed file access-time updates over the past seven days and names the affected datasets. (#753)

### Fixes

- The 7-day and 30-day **Timeline** views load faster and keep the server more responsive during refreshes. (#754)
- **Power** could show unrealistically low standby wattage on drives with incomplete power data. Estimates now stay within the range set by neighboring power states. (#746, #748)
- For local development, `task dev` now starts both the server and the UI and prepares the drive database automatically. (#749)

### Security

- A malformed TrueNAS version string could stall SpinWatch for several seconds. (#760)
- Manual GitHub checks could let untrusted code modify the cache used to build releases. (#760)

### Drive database

- SpinWatch now recognizes seven more Ultrastar SATA models across the HC310, HC320 and HC530 lines. On these drives, Standby Y means the disk is still spinning at reduced speed. Returning to full speed no longer counts as a wake. (#746)

### Upgrade notes

- If you include estimates in **Power**, past energy totals can change after the upgrade, especially for drives that report Standby Y. (#746, #748)
- SpinWatch reclassifies past Standby Y readings on the seven Ultrastar models. Wakes already logged and their attributed causes stay in history. (#746)
- Stable installs can keep using `latest`. If you use the old dev images, update Compose, remove `SPINWATCH_PACKAGE_SUFFIX`, and set `SPINWATCH_TAG` to `dev` or a SHA tag verified on both `core` and `probe`. (#744)

## 0.1.0 — 2026-12-24

[eBPF](https://ebpf.io/) replaces fanotify as the capture backend. SpinWatch now hooks ZFS file operations, physical reads and transaction group (TXG) syncs in the kernel. This adds data fanotify could not provide, while being more performant:

- Directory walks and other metadata reads that reach the disks.
- Files and directories being created, renamed or deleted.
- Permission, ownership, ACL and extended attribute changes.
- ARC hits distinguished from reads that reach the disks.
- Delayed writes linked to the TXG flush that wakes a disk, with likely writers.
- Names and command lines of programs that exit within moments of starting.

### Enhanced tracing

ZFS collects writes in memory and flushes them to disk as a transaction group. By default, SpinWatch lists the programs that wrote to the pool shortly before a flush as likely writers. **Settings → Enhanced tracing** records which transaction group each write was committed to. (#656) This adds:

- Verified writers: the programs whose writes were in the flush that woke the disk. **Events** shows them with the TXG number.
- The number of ZFS commits each program made to that flush, per dataset.
- How many of a program's write wakes were matched to a flush.

Enhanced tracing is off by default as it adds additional overhead.

### Features

- Wakes name the program whose read or write reached the disks. When several programs wrote, the others are listed under **Also wrote**. (#656)
- **System → Capture** shows how completely each pool was watched, including gaps. An alert is raised if eBPF can't start. (#656)
- The probe no longer mounts `/mnt`. Datasets are recorded instead of file paths. (#656)
- Wakes during a replication task are marked **During TrueNAS Replication**. (#656)
- Merged bars on **Timeline** link to each process, **Debug** shows live capture health, and **Sleep inspection** drops two rows that gave no verdict. (#656, #723, #730, #737)

### Fixes

- **Pools**: a failed status check no longer clears a degraded pool alert, and a running TRIM is detected. (#656)
- **Timeline**: an unreadable drive turning active no longer counts as a wake unless it was just seen asleep, and back-to-back processes no longer merge. (#656, #728)
- **Spin-down fix**: no longer suggested when already active, and its effect on SATA overheating alerts and self-test reports is now explained. (#728, #729)
- **Change markers**: new markers default to the current time, not the time the page was opened. (#739)

### Security

- Some passwords in process and cron command lines were stored unmasked, visible to signed-in users or in database backups. More forms are now masked, but masking is still best effort. (#738)
- Logins in the TrueNAS address and malformed API keys are now removed from connection errors and the probe log, which signed-in users can read. (#738)

### Known limitations

- Activity on zvols (VM and iSCSI disks) is not captured, so wakes they cause can't be attributed to them. (#677)

## 0.0.5 — 2026-12-21

A minor release before the eBPF feature: version-change markers, seconds on a zoomed-in Timeline, and layout fixes.

### Features

- SpinWatch now records when its version changes and lists each change under **App version changes** on **Change markers**, with a before/after comparison. To show them on the timelines, turn on **App version markers** in the Dashboard settings. (#720)

### Fixes

- Zoomed in close on **Timeline**, the cursor label now shows seconds instead of staying on the same minute. The zoom badge reads **MAX ZOOM** and no longer claims one-minute resolution. (#718)
- Errors and empty-list messages that ran into card borders are now padded. (#721)
- Dragging a stat card in **Dashboard settings** no longer makes a scrolled panel jump. (#722)

### Upgrade notes

- This release changes the database. To go back to 0.0.4, restore the `pre-migrate` backup SpinWatch takes during the upgrade; anything recorded after the upgrade is lost. (#720)
- Version history starts after 0.0.5 is installed, so the first marker appears at your next version change. (#720)

## 0.0.4 — 2026-12-17

Power lets you go from a month or year of drive history to the wakes and activity on a single day. This is the last release to use fanotify before SpinWatch switches to eBPF.

### Features

- On **Power**, select a day in Month or Year view, or pick a custom range with **Dates**. Copy the link to reopen the same drive and dates. (#714)
- Connect with a Readonly Admin key for monitoring, or use one Full Admin key for both monitoring and managing fixes. With a read-only connection, SpinWatch asks for a separate key when you apply a fix. (#715)
- **System Patches** offers the spin-down fix on TrueNAS 27 and shows **Fix is active** once SpinWatch confirms it. On newer releases, the card tells you which versions have been tested. (#645, #672)
- SpinWatch recognizes TrueNAS 27's TrueSearch indexer and search service when they access a pool. (#672)
- The live-updates warning appears only on Dashboard, Power, Timeline and Events. (#645)

### Fixes

- The database reset dialog now reminds you to restart SpinWatch in TrueNAS after a reset. Until you restart, a drive that stays in the same power state can show no reading. (#671)

### Security

- The probe includes Go HTTP fixes for excessive CPU use and a connection reuse bug that could expose HTTPS requests to a configured proxy. (#674)

### Upgrade notes

- SpinWatch now connects only to the NAS it runs on. If automatic setup fails or you set `PLATFORM_HOST`, use that NAS's IP address and the TrueNAS web UI's own port. Bypass any reverse proxy. (#715)
- On TrueNAS 27, use Full Admin when creating a new key to manage fixes. Existing System Cron Write keys carried over from 25.10 still work. Monitoring alone needs only Readonly Admin. (#672, #715)

## 0.0.3 — 2026-12-07

SpinWatch masks recognized credentials in captured command lines and lets you browse older wakes by pool. The Dashboard warns when something may be resetting a drive's idle timer.

### Features

- On Events, filter wakes by pool and select **Load more** to reach older history. (#635)
- The Dashboard's **Wake Causes** card shows each cause's latest wake in your 12- or 24-hour format. **Share** uses all attributed wakes in the selected window, and the footer shows total and unattributed wakes. The card counts monitored pools only. (#641)
- When a drive stays spinning past its HDD Standby time without platter I/O, the Dashboard flags possible idle timer resets. The warning links to Sleep inspection and, where it applies, the spin-down patch. (#633)
- **Settings → Diagnostics** lets you choose, preview and download a report. The default uses labels in place of system identifiers and leaves out command lines and raw log text. Check the preview before sharing a report with **Real names** enabled. (#601)
- Open the Dashboard gear to choose and reorder cards, including **Live power** and **Power saved**, and set which pools and tracks to show. Dashboard settings follow you between browsers and are separate from Timeline settings. (#606, #612)
- The Power page separates totals for monitored hard drives from per-drive figures and shows how many drives contribute when coverage is incomplete. (#604)
- The timeline detail panel shows the app, container, image and runtime for containerized processes. Select the name at the top to open the full details. Sleep inspection shows the apps, shares and tasks configured on a dataset. (#603, #607)

### Fixes

- Failed page loads offer **Retry**, a failed refresh keeps the last loaded data, and failed actions show an error. The alert action is now called **Clear**. (#638)
- Obsolete ATA NV-cache power modes now report `UNKNOWN 0x40` or `UNKNOWN 0x41` without a known power level. (#640)
- The probe recovers more reliably after a TrueNAS middleware restart. A failed read of running jobs is retried after reconnecting, and a failed expiry check keeps the last known API key expiry. (#622)
- Panning keeps the selected zoom preset. Hovering or focusing a timeline marker brings it in front of overlapping markers. (#606, #607)
- When a drive refuses a standby request, SpinWatch shows the reason returned by the probe for supported refusals. (#607)

### Security

- SpinWatch now masks recognized credentials in captured process command lines, TrueNAS cron commands and existing database records. Previously, credentials in those commands could be visible to anyone with access to the relevant SpinWatch pages, database backups or exports. Process entries that differed only by a masked credential are merged. (#609)

### Drive database

- Recognizes Toshiba E300, Toshiba N300 Pro and additional Seagate Medalist drives. Researched coverage remains at 1,225 models across 115 families. (#611)

### Upgrade notes

- Database backups and exports made before the credentials migration can retain unmasked credentials. Remove copies you no longer need. (#609)
- The probe container now reports health. TrueNAS can show a running unhealthy probe as **Starting** and the app as **Deploying**. (#634)

## 0.0.2 — 2026-11-28

Wakes caused by ZFS itself now get a cause, more TrueNAS services are named, and the UI shows times in your own time zone.

### Features

- System shows when a probe sensor has stopped or recovered, and warns while one is stopped. (#591)
- More TrueNAS services are recognised as the cause of a wake: FTP, SSH and SFTP logins (including TrueNAS 27), virtual machines, ZFS event notifications, cron, and `zfs`, `zpool` and `midclt` commands. (#593)
- The timeline draws active a step brighter than idle, so the two are easier to tell apart. (#599)

### Fixes

- A wake caused by a snapshot, a property change, a dataset being created or destroyed, or a scrub used to have no cause. It now shows as the operation, or as the new `ZFS metadata sync` cause on Wake Causes when no operation is in view. (#592)
- Logs, the header clock and Debug showed UTC and ignored the 12h/24h setting. They now use local time and follow the setting; an expanded log row keeps the original UTC timestamp alongside. (#598)

## 0.0.1 — 2026-11-26

The first versioned release. SpinWatch records when each hard drive in a TrueNAS SCALE box spins down and wakes, and names what woke it.

### Features

- A timeline per pool and drive: active, idle, standby and EPC states, each wake, the processes doing I/O, scrubs and scheduled tasks on one axis.
- A cause for every wake: the process, file and app or container behind it, or the scrub, snapshot, SMART test, host daemon or TrueNAS task when no file was touched.
- A page per drive estimating its power use and the energy standby saved.
- Sleep inspection per pool, before-and-after comparison of a settings change, and alerts for drives that never sleep or have stopped sleeping.
- The TrueNAS 25.10 spin-down fix, as steps or applied for you, and putting a drive or pool into standby from the UI.
- Supports TrueNAS SCALE 25.04 and 25.10, with 27 ahead of its release.

### Drive database

- 1,225 HDD models with researched data across 115 families, 141 of them complete.
