# Replacement capture

Records a ZFS disk replacement while it happens, and renders it in SpinWatch at
`/capture`.

A replacement is a one-shot event — DEGRADED, pull, insert, resilver — and
almost none of what it produces is written down anywhere. Some of it is data the
app cannot reconstruct afterwards at any price.

## What it captures, and why each piece is here

**A continuous follower on `zpool events -f -v`.** The kernel zevent stream, for
the whole window. Beyond being the richest record of the replacement, this is
the measurement [#227](https://github.com/justo/spinwatch/issues/227) needs: the
plan to replace the `zpool status` poller with a stream follower is gated on
whether a follower keeps up with the kernel's **bounded** ring
(`zfs_zevent_len_max`, default 512 — a follower that falls behind loses events
permanently). A resilver on a pool with a failing member is the heaviest event
load that pool will ever produce. If a follower survives this, it survives
anything.

**Stage snapshots.** At each point you mark:

| File | Answers |
|---|---|
| `zpool-status.txt` | `zpool status -LPv` — the `replacing-N` container, per-vdev state, scan-line progress |
| `zpool-list.txt` | capacity and fragmentation as the resilver runs |
| `zpool-events.txt` | the ring's current contents, so ring pressure is visible per stage |
| `disk-query.json` | `disk.query` with `{"extra": {"pools": true}}` — whether the platform tracks the swap live, which is the claim [#231](https://github.com/justo/spinwatch/issues/231) rests on. The plain call returns `"pool": null` for every disk, hence the explicit form |
| `core-jobs.json` | `core.get_jobs` — whether `pool.replace` appears as a middleware job with an initiator and exact bounds ([#237](https://github.com/justo/spinwatch/issues/237)) |
| `smartctl-<dev>.json` | full `smartctl -x` per pool member — the dying drive's SMART record before it leaves, and the new drive's baseline. Skipped by `--light` |
| `progress.log` | the `scan:` paragraph, sampled every `CAPTURE_PROGRESS_SECONDS` (default 300). This is the resilver's percent, throughput and ETA over time, and what the app's progress card draws |

`smartctl -x` is a full read and **will spin an idle drive up**. That is
acceptable at a stage boundary you chose, which is why the automatic boot
snapshot passes `--light` and skips it — a redeploy must not wake every drive in
a disk-sleep monitor. The two things that do run on a timer, the event follower
and the progress sampler, do no device I/O at all.

## Usage — deploy and forget (the intended path)

The capture runs **inside the probe container**, which is the one with `nsenter`
and `pid: host`. Set two variables and redeploy; nothing else is needed:

```bash
CAPTURE_AUTOSTART=1
CAPTURE_POOL=YOURPOOL      # optional; unset samples every pool
```

The probe entrypoint then, on every container start, **resumes** an interrupted
run if there is one and **starts** a fresh one otherwise, takes a light baseline
snapshot, and begins sampling progress. That is what makes a cold swap need no
SSH at all: the reboot brings the container back, and the container resumes the
run. Watch it at **/capture**.

`CAPTURE_AUTOSTART` defaults to `0`, so nothing happens unless you ask for it.
Nothing the capture does can stop the probe starting — every failure is logged
and swallowed.

Take the stage snapshots you care about with `docker exec`:

```bash
docker exec spinwatch-probe capture.sh snapshot pre-pull
docker exec spinwatch-probe capture.sh snapshot post-insert
```

### Running it on the host instead

The same script works on the NAS host as root, with `--dir` pointing somewhere
core can read. Note that with the stock compose `core`'s `/data` is a **named
volume**, not a bind mount, so there is no host `/data` behind it — either use
the container path above, or resolve the volume:

```bash
bash capture.sh start --dir "$(docker volume inspect -f '{{.Mountpoint}}' spinwatch-capture)"
```

### Cold swap (no hot-swap bays) — the usual case

Do **not** hot-plug a drive on a chassis without hot-swap bays to make this
script's life easier. A degraded pool has reduced or no redundancy, and hand-
inserting SATA power risks a rail sag that lands on the members still holding
your only copy. Power down and swap.

```bash
bash capture.sh start --pool YOURPOOL --note "replacing the failing member"
bash capture.sh snapshot pre-pull            # while still DEGRADED

# shut down, swap the drive, boot

bash capture.sh resume                       # reattach to the same run
bash capture.sh snapshot post-insert         # before/at zpool replace
bash capture.sh snapshot resilver-mid        # any time during
bash capture.sh snapshot resilver-done       # scan line reads complete
bash capture.sh stop
```

`resume` continues the *same* run rather than starting a second one, and records
the interruption. The kernel's event ring does not survive a reboot, so the log
genuinely has a hole in it; the app shows the gap explicitly so nobody later
reads it as a quiet pool. `start` refuses to run over an interrupted capture and
points you at `resume`.

### Hot swap, if you do have the bays

```bash
bash capture.sh start --pool YOURPOOL
bash capture.sh snapshot pre-pull
bash capture.sh snapshot post-pull           # drive removed, pool still up
bash capture.sh snapshot post-insert
bash capture.sh snapshot resilver-done
bash capture.sh stop
```

`capture.sh status` prints the same state the app shows. Stage names are free
text; the ones above are only a suggestion.

The app polls the directory every 10s and shows run state, follower liveness,
event counts by class, ring headroom, and every stage — so "is it still
running?" is answered without SSH.

## Output is real data — never commit it

The output contains real pool names, drive serials, hostnames and absolute
paths. `captures/` and `tools/capture/captures/` are gitignored, and so is the
default `/data/capture`, which is outside the repo entirely.

Do not paste raw output into issues, PRs or commit messages. If a capture needs
discussing, quote the shape and substitute placeholders (`pool2`, `SERIAL123`,
`mynas`) — see the "No private information" section of the root `CLAUDE.md`.

## This is temporary

It exists to record one drive replacement. `bash` in the probe image, the
entrypoint wrapper, the `spinwatch-capture` volume and the `/capture` page are
all here for that, and are expected to come out afterwards — keep them together
so removing them is one revert.

## Notes

- The follower and the heartbeat both survive your SSH session (`nohup`). The
  heartbeat rewrites `status.json` every 10s, which is how the app tells a live
  capture from one whose host rebooted — a run that stops heartbeating without
  a clean `stop` shows as **Stalled**, not Running.
- Only one run at a time; `start` refuses while one is active.
- `stop` is not required for the data to be readable. A finished run stays on
  disk and stays visible in the app; `start` simply begins a new one.
