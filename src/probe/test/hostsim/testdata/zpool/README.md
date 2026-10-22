# `zpool status -LP -t` fixtures

Captured from a TrueNAS SCALE 25.10.7 guest on the VM rig (#271), zfs-2.3.9-1,
with the exact argv `hostcmd.zpoolStatusCmd` uses. Verbatim, tabs included — the
rig's pool names, serials and partitions are invented by construction, so
nothing here was sanitised.

What the rig cannot produce is a *value*: these are sparse files, so the shapes
are real and the devices are not. Rates, ETAs and byte counts in the scan lines
below are nonsense; the wording and the layout around them are not.

The `status-*` files were induced on 2026-09-21 against 3 GiB of incompressible
data written into the pools first — without it a scrub finishes in under a
second and there is no in-progress state to read. `zfs_scan_suspend_progress=1`
brakes a running scan hard enough to sample it at leisure (it is a brake, not a
freeze: progress still crept from 17.66% to 19.01% over 15s), and
`raidz_expand_max_reflow_bytes` does the same for an expansion.

Counters come from `zinject -d <member> -e corrupt -T read -f 100`, states from
`zpool offline [-f]`, and the expansion ran on a throwaway `pool3` built from
four spare vdev files so the real topology was never touched.

| File | What it pins |
|---|---|
| `status-LP-t-pool1.txt` | raidz2 + mirrored log + cache + AVAIL spare. `(untrimmed)` on every leaf including the spare, and `logs` carries a trailing TAB that `cache` and `spares` do not |
| `status-LP-t-pool2.txt` | Two-device mirror, the simplest whole-pool shape |
| `events-v.txt` | `zpool events -v`: the `TIME CLASS` header, one unindented line per event with a space-bearing timestamp, and indented `key = value` detail. Read by core's `parseEventLine` (#283) and the probe's `zeventParser` (#227), which is why this one fixture is consumed from both trees. Its header times are host-local and its `time` lines are the epoch — they differ by the rig's zone |
| `status-LP-t-boot-pool.txt` | A fresh install names its boot pool `boot-pool`, not the CORE-era `freenas-boot` every older fixture carries |
| `status-scrub-in-progress.txt` | The three-line scan paragraph with a percentage and an ETA |
| `status-scrub-finished.txt` | `scrub repaired 0B in …` — past tense, must not register as work in progress |
| `status-degraded.txt` | A DEGRADED pool with its `status:` and `action:` paragraphs, and an `OFFLINE` leaf |
| `status-spare-inuse-resilvering.txt` | A spare activated: `spare-0` nests leaves a level deeper than any other layout, and `spares` reads `INUSE     currently in use  (untrimmed)`. Braked at 0%, which is where `no estimated completion time` comes from |
| `status-resilvering.txt` | The same, mid-resilver: `(resilvering)  (untrimmed)` — two parenthesised groups on one leaf |
| `status-spare-inuse-resilvered.txt` | Resilver finished, pool still DEGRADED, spare still INUSE |
| `status-online-spare-still-attached.txt` | The member back ONLINE and the spare **not** released — a healthy pool whose raidz2 carries five leaves |
| `status-rebuild.txt` | A sequential rebuild: `resilver (mirror-0) in progress`. OpenZFS 2.3 prints no `rebuild in progress` line at all |
| `status-rebuild-finished.txt` | **Two `scan:` lines at once** — a finished scrub and a finished rebuild, tracked separately |
| `status-initializing.txt` | `(initializing)` per leaf, with no scan line of its own |
| `status-faulted.txt` | `zpool offline -f`, and ZED activating the spare by itself. The faulted leaf carries **unparenthesised** note text before the trim column: `FAULTED  0  0  0  external device fault  (untrimmed)` |
| `status-checksum-errors.txt` | Injected corruption, scrubbed three times: the only non-zero counter in the tree, printed abbreviated as `3.66K`, beside a `see:` line whose URL colons must read as continuation text |
| `status-expanding.txt` | Raidz expansion — its own `expand:` key, `expansion of raidz1-0 in progress`, and **whole-disk leaves** with no partition suffix |
| `status-expanded.txt` | The same finished, with `scan:` and `expand:` adjacent because `zfs_scrub_after_expand` fires a scrub on completion |
| `status-special-dedup.txt` | A throwaway `pool3`: mirror + `dedup` + `special`. Both headers carry the trailing TAB `logs` does, and `dedup` prints **before** `special` whatever order `zpool create` named them in (#310) |
| `events-v-scrub-trim.txt` | `zpool events -v`, every event from one `zpool scrub pool1` then `zpool trim pool1`, captured 2026-10-18 (zfs-2.3.9-1), header line kept. Pins `pool` on scan events and that TRIM posts `trim_start`/`trim_finish` **per leaf vdev** (six of each), interleaved with `history_event` (#335) |
| `events-v-rebuild-resilver.txt` | `zpool events -v` from `zpool attach -s pool2` (sequential rebuild) then a plain `zpool attach` (healing resilver), 2026-10-18. `resilver_start`/`resilver_finish` carry `resilver_type = "sequential"` or `"healing"`, and ZFS **scrubs by itself** as soon as a sequential rebuild finishes (#335) |
| `events-v-initialize.txt` | `zpool events -v` from `zpool initialize pool2`, 2026-10-18. **No `initialize_*` class is posted** — only `history_event` with `history_internal_name = "initialize"` and `vdev=<path> activated` / `complete`, one per leaf |
| `events-v-raidz-expand.txt` | `zpool events -v` from `zpool attach pool3 raidz1-0 /dev/sdn` (a throwaway pool on the spare disks) through the scrub that follows, 2026-10-18. Expansion, like initialize, is visible only as `history_event` — `raidz vdev expansion started` / `completed` |
| `events-v-snapshot.txt` | `zpool events -v` from `zfs snapshot`, `zfs snapshot -r`, `zfs destroy`, `zfs destroy -r`, then middleware's `pool.snapshot.create`/`delete` (recursive) on a throwaway `pool1/sw338` with children `a` and `b`, three seconds apart, 2026-10-22 (#338). Snapshots post no class of their own: each is a `history_event` with `history_internal_name = "snapshot"` or `"destroy"` and the full `ds@snap` in `history_dsname`, **one per dataset** for a recursive call, all in one txg at one timestamp. No `history_who` and no `history_command` — the CLI and middleware are indistinguishable |
| `events-v-snapshot-task.txt` | `zpool events -v` from a periodic snapshot task on `pool1/sw338` (recursive, 1-hour lifetime) firing on its own schedule, with two snapshots named in its schema and two years old waiting, 2026-10-22 (#338). The run snapshots at `:00.04` and the retention prune follows within 0.2s: six `destroy` events, one txg per dataset, both expired snapshots of a dataset in the same txg |
| `events-v-snapshot-27.txt`, `events-v-snapshot-task-27.txt` | The same two series run on a TrueNAS 27.0.0-RC.1 guest (zfs-2.4.4-1), 2026-10-22 (#338): every event carries the same keys in the same order, so the shape holds across the OpenZFS 2.3 → 2.4 line |
| `zpool-events-classes.txt` | The event classes a real fault-and-repair cycle emits, in order (#283) |
