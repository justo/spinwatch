# Captures owed

Every parser in `src/probe` that reads host output, what to run on the NAS to
settle its shape, and whether running it wakes a drive. Companion to
`docs/2026-09-11-unproven-assumptions.md`, which says what each one is assumed
to be and what breaks if the assumption is wrong.

**This is a live queue.** A change that lands an `UNVALIDATED(#N)` marker adds a
section here in the same commit; a capture that lands deletes one along with its
marker. `scripts/check-validation-markers.sh` fails the build on a marker whose
issue has no section here, so the two cannot drift — see the *Unproven
assumptions* section of the root `CLAUDE.md`.

**Read this first:**

- **Send raw output.** Do not scrub it before sending. Column widths and field
  lengths are what these parsers key on, so a find-and-replace over a fixed-width
  table can destroy the thing under test and hand back mangled evidence.
  Sanitisation happens one step later, by hand, when the fixture is derived — see
  `src/probe/test/hostsim/testdata/README.md`. The raw sample is never committed.
- **Check the wake column.** This is a disk-sleep monitor; a capture that spins
  the array up manufactures the very event the app exists to explain, and
  poisons whatever the timeline was showing. The two that wake drives are worth
  running deliberately, once, at a moment when the drives are already awake.
- **Everything here is read-only.** Nothing below changes a setting, and nothing
  needs a write-scoped API key.

## 1. smartctl — #275

The signal the whole app is built on.

| | |
|---|---|
| Wakes drives | **No** — `-n standby` answers from cached registers, which is the point |
| Run as | root |

```sh
# For each monitored drive, and record the exit code — smartctl encodes drive
# state there and we need to see the two cases agree.
for d in /dev/sda /dev/sdb /dev/sdc; do
  echo "=== $d"
  smartctl --json --nocheck=standby --device=sat --info "$d"
  echo "exit=$?"
done
```

Wanted: **at least one drive spinning and one in standby**, in the same run. The
standby one is the load-bearing case — it tells us whether `power_mode.name` is
reported at all, whether identity survives the early exit (`Inventory` runs every
poll and #60 compares serials), and what the exact state spelling is.

A third case worth having if it is ever easy: the output for a device that is
**not there** (`smartctl --json --nocheck=standby --device=sat --info /dev/sdz`).
It exits with the same bit set as a standby drive, and the only thing separating
them is a message severity. Getting that wrong renders a dead drive as the
best-behaved one on the dashboard.

> This capture settles a disagreement already visible in the repo:
> `docs/REQUIREMENTS.md`, `test/live/live_test.go`'s `knownStates` and
> `drives.spinningStates` list three different vocabularies, and only the last
> admits a combined `ACTIVE`-or-`IDLE` spelling. One of them is wrong about real
> hardware and the output of this command says which.

## 2. zpool status — #276

| | |
|---|---|
| Wakes drives | **No** — kernel state, no device IO |
| Run as | root |

```sh
zpool status -LP -t <pool>          # each monitored pool
```

Wanted: the healthy baseline now, and then the same command again **during** a
scrub and **during** a resilver. The degraded and resilvering config blocks are
the shapes that matter and the ones never seen — a healthy pool exercises almost
none of the parser. If a scrub is scheduled, catching it mid-run is the whole
capture.

If a spare is ever attached, one capture with `AVAIL` and `INUSE` rows present
settles the last branch.

## 3. blkid — #277

| | |
|---|---|
| Wakes drives | **YES — raw-probes every block device** |
| Run as | root |

```sh
blkid -o export
```

One run, once, while the array is already awake. This is why the probe only runs
it at startup. Wanted: the full output including the non-ZFS devices — the EFI
partition, swap, the boot pool — because the parser has to *ignore* those and
nothing has ever proven it does.

## 4. zfs mount — #277, #281

| | |
|---|---|
| Wakes drives | **No** — reads `/proc/self/mounts` |
| Run as | root |

```sh
zfs mount -j
```

The most silent failure in the tree: it is JSON, so a key we have wrong does not
fail to parse, it decodes to zero and the probe runs with no watch paths and no
error. The capture also settles #281 in one shot — whether `/mnt/.ix-apps` and
`/var/db/system` really appear, and under which dataset names.

## 5. journalctl — #278

| | |
|---|---|
| Wakes drives | **No** — but the journal itself lives on the boot pool |
| Run as | root |

```sh
journalctl --since "2026-09-11 03:00:00" --until "2026-09-11 03:10:00" \
  --output json --no-pager
```

Wanted: a ten-minute window **spanning a drive wake you can point at** — pick one
off the SpinWatch timeline and capture its window. The shape matters less than
the contents: the real question is whether `daemonRe` names the daemons that
actually wake a parked drive here, and only a window with a known wake in it can
answer that.

Worth noting in passing whether the `--since` local-time layout landed the window
where you expected. If the host reads it as UTC, every query the probe makes
silently misses.

## 6. sysfs, /proc, kstat — #280

| | |
|---|---|
| Wakes drives | **No** |
| Run as | root |

```sh
ls -l /sys/block/sda/device/scsi_generic/       # each monitored drive
cat /proc/spl/kstat/zfs/<pool>/txgs | head -40
cat /proc/self/mountinfo
cat /proc/<pid>/cgroup                          # a TrueNAS app, and a middlewared child
```

The sg-handle path is the one with teeth: `errNoSGHandle` is a **permanent**
verdict, so if this array's HBA presents a different layout, EPC is retired for
that drive until the probe restarts.

The `txgs` head is enough to settle the column header. A second capture a few
seconds later would also show how deep the ring is, which is what says whether
the 5s poll can miss a flush (#284).

## 7. TrueNAS middleware — #279

| | |
|---|---|
| Wakes drives | **No** |
| Run as | the `READONLY_ADMIN` key the probe uses |

```sh
midclt call auth.me
midclt call api_key.query
midclt call systemdataset.config
midclt call pool.dataset.attachments '"/mnt/tank/media"'   # one monitored dataset
midclt call core.get_methods | head -c 2000
```

`auth.me`'s `roles` came back ejson-wrapped as `{"$set": [...]}` and we only
found that by being wrong about it once. The rest of the shape has had no such
correction. Each failure is a feature switching itself off quietly.

Two trains matter (25.10 and 26.0) but one is enough to start.

## 8. Version banners and nsenter — #282

| | |
|---|---|
| Wakes drives | **No** |
| Run as | root |

```sh
zfs version; blkid -V; hdparm -V; journalctl --version
openSeaChest_PowerControl --version
# And the two failure paths the classifier keys on, from inside the probe container:
nsenter --target 1 --mount -- nosuchbinary ; echo "exit=$?"
```

The nsenter half is not cosmetic: those two strings are how the probe tells "the
host lacks this binary" from "the probe lacks `CAP_SYS_ADMIN`", which have
opposite remediations, and hostsim reproduces them from the same source as the
classifier — so the test proves only that the two agree with each other.

## 9. zpool events — #283

| | |
|---|---|
| Wakes drives | **No** — kernel ring |
| Run as | root |

```sh
zpool events -v | head -200
```

## 10. Timings — #284

Not a capture, a measurement. Whenever any of the above is run, `time` it. Every
timeout, poll interval and backoff in the probe was reasoned about and none was
measured; `blkid` across a full array and `openSeaChest --showEPCSettings` are
the two whose real cost matters most.

---

## What happens to a sample

1. Raw output is read and discarded — not committed, not written to the tree.
2. A fixture is derived from it by hand, identifiers replaced, into
   `src/probe/test/hostsim/testdata/<tool>/`, with a README recording what it was
   captured from.
3. `hostsim` replays it instead of echoing an invented shape, and the parser
   tests read the same file.
4. The `UNVALIDATED(#N)` marker comes out and the issue closes.
   `scripts/check-validation-markers.sh` fails the build if a marker outlives its
   issue, so the two cannot drift.
