# Testing above the drive layer — the TrueNAS VM tier

Status: proposal, for review. (26.0 here is the release since renumbered 27.)

## The problem

The probe's entire contract with the host is tested against fiction. #271 states it
plainly: `test/hostsim` stubs every host binary with output written by whoever wrote
the parser, so the integration test proves the parser agrees with itself. Four tools
already collect real host output and every one has its output gitignored, because no
scrubbing step was ever written.

Two further gaps follow from having exactly one real machine:

- **The support window is untestable.** `docs/PLATFORM-SUPPORT.md` scopes every #224
  ticket to 25.04 / 25.10 / 26.0, with real API divergence between them. One NAS runs
  one release, so the matrix in that document is research rather than something anyone
  can check.
- **Failure states are unreachable.** A degraded vdev, a member named by partuuid
  (#287, #295), an expired API key, a `middlewared` restart mid-sweep — none of these
  are things to provoke on a production NAS.

A TrueNAS VM in a cloud account closes all three for everything above the drive layer,
and removes the home network from the automated loop entirely.

## Two ladders, kept separate

These get conflated. They are independent.

**Fidelity** — how real the thing under test is:

| | What is real | Cost |
|---|---|---|
| Replay (`test/hostsim`) | the exec boundary | free, CI |
| ZFS on loopback | ZFS, mounts, fanotify | free, CI |
| **TrueNAS VM** | **+ middleware, apps, releases** | **this plan** |
| Real NAS | + drives, SMART, EPC | manual, human-run |

**Deploy speed** — how code gets onto the VM:

| | Mechanism | Loop |
|---|---|---|
| **A — no build** | ssh, run host commands raw | seconds |
| B — binary swap | bind-mount a built binary into the running container | ~10s |
| **C — local build** | `deploy.sh` → `docker save`/`load` | ~1–2 min |
| D — GHCR | `release.yml` publishes, VM pulls | ~5 min |

Phase 1 builds the **TrueNAS VM** fidelity tier with the **A** and **C** deploy paths.
B and D are deferred.

## Phase 1 scope

Phase 1 stands up one TrueNAS SCALE 25.10 guest in a nested VM, with one hardcoded ZFS
topology, reached by the **A** and **C** deploy paths.

Where that VM runs — provider, instance type, sizing, cost, credentials and the access
path — is deployment detail rather than project knowledge, and lives in a separate
private infrastructure repository. It dates fast, differs per person, and means nothing
to a contributor reading this. What follows is the part that does not change if the VM
moves.

### Guest storage

Sparse-file-backed **virtio-scsi** disks, not in-guest loop devices. Same near-zero
disk usage, but each device keeps a `/sys/block` entry, an sg handle, a settable
serial and a `/dev/disk/by-id/` path — all of which the probe's identity layer needs
and a loop device does not have.

Every disk gets an explicit `serial=`. Without it, serials are blank or duplicated,
and since the `disks` table is keyed by serial the identity layer misbehaves in ways
that look like bugs and are not.

Pools are created **through the TrueNAS UI or API**, never by hand with `zpool create`
on raw files. A pool middleware does not manage is invisible to `pool.query` and
`pool.dataset.attachments`, which is half the reason the VM exists.

### The topology (hardcoded, one set)

```
pool1   raidz2   4 disks       data
        log      2 disks       mirrored SLOG
        cache    1 disk        L2ARC
        spare    1 disk
pool2   mirror   2 disks       second pool
boot-pool              whatever TrueNAS installs onto
```

Ten data disks plus boot. Each element earns its place — see *Findings* below. If this
proves too much for a first pass, the minimal version is `pool1` as a 2-disk mirror and
`pool2` as a single disk; everything else is additive.

Plus, configured through the UI so middleware has something to report: one SMB share,
one snapshot task, one cloud sync task, and one installed app.

### Deploy paths

- **A (no build).** ssh to the guest, run `midclt call …`, `zpool status`, `zfs mount -j`,
  `cat /proc/spl/kstat/zfs/<pool>/txgs`, `journalctl`. No SpinWatch involved. This is
  expected to be the majority of use.
- **C (local build).** The existing path, unchanged: `task infra:deploy` →
  `infra/deploy.sh` → `remote-load.sh`, with `docker-compose.local.yml` pinning
  `pull_policy: never`. The VM is just another target host.

## Deliberately excluded from Phase 1

Listed so the boundary is explicit, not to imply these are unwanted:

- The multi-release matrix (25.04 / 26.0 golden images). One release first.
- Additional or parameterised topologies; a declarative topology file.
- The `smartctl` power-state shim that derives STANDBY/ACTIVE from `/proc/diskstats`.
  Without it drives never sleep, so no wake events and no attribution testing.
- Deploy paths B and D, and any GHCR dev-tag namespace.
- Running iX's own `tests/api2` suite against the VM as a fidelity check.
- Any change to `release.yml`'s single path to `latest`.
- Sampler (#271) integration.

## Findings that motivate the topology

Verified against the tree at `921286b`:

- **`logs`, `cache`, `special` and `dedup` sections have zero fixtures** anywhere in
  probe or core. `src/core/server/src/poller/vdevState.ts:60` carries a branch written
  specifically for them — *"a kernel name that simply has no membership is somebody
  else's device (a log or cache SSD)"* — which is load-bearing for the #287 fallbacks
  and which nothing exercises.
- **`raidz` appears 4× in the probe's parser tests and 0× in `vdevState.test.ts`.**
  Core's per-pool leaf↔membership join — closed-set matching, the one-to-one fallback,
  the `UNRESOLVED` stamp — has only ever been tested against mirrors and single devices.
- **Spares are handled**, with a fixture: `parseVdevs` skips `AVAIL`/`INUSE` so they do
  not grade `warning`. The consequence is that a spare going `INUSE` — a drive failed
  and the spare took over — is invisible to core. Whether that is correct is a design
  question this rig can settle with a real transition rather than an argument.
- A fresh SCALE install names its boot pool `boot-pool`, while every fixture in the tree
  says `freenas-boot` (a CORE-era name kept through an upgrade). Not a bug —
  `placement.go` compares against the monitored pool set rather than a hardcoded string
  — but the VM will exercise the renamed path that fixtures never do.

## Rules that carry forward

- **Shapes, not values.** The VM settles method names, key names, ejson wrapping, error
  codes, capability sets and text formats. It cannot settle values: `disk.query` returns
  a real envelope around a meaningless model and rotation rate. A VM-derived fixture may
  pin structure and must never pin a value.
- **Classify every finding by whether it could happen on real hardware.** A loop device
  has no serial; a real disk always does. A blank-serial crash found that way is a
  robustness finding, not a correctness one.
- **VM output needs no scrubbing.** Invented serials, placeholder pool names, no real
  hostnames — so unlike NAS captures it can be committed straight into
  `test/hostsim/testdata/`. This is precisely #271's blocker, dissolved for everything
  above the drive layer.
- **Deploy path C is what we believe.** A and B are for exploring and are allowed to
  lie — notably, a probe binary run bare on the host picks up TrueNAS's own smartctl
  rather than the bundled ≥7.5 one that `power_mode.name` requires.

## Exit criteria

Phase 1 is done when a guest is reachable, `zpool status` on it shows the full topology
with `midclt call pool.query` agreeing, `task infra:deploy` puts a locally built image on
it and SpinWatch serves its UI against real pools — and then:

> **One fixture derived from guest output is committed to `test/hostsim/testdata/` and a
> test consumes it.**

That last one is the real criterion. The rest is plumbing, and the plumbing's own
acceptance checks live with the infrastructure.

## Open questions

- Do GitHub-hosted runners expose `/dev/kvm`? OpenZFS boots full KVM VMs on stock
  `ubuntu-24.04` runners, which suggests yes. If so a free CI tier exists for the
  loopback-ZFS and possibly the VM tier, and the standing cloud rig becomes purely
  interactive. Worth a ten-minute test.
- Whether a guest's install is automatable end to end, or whether it is a one-time manual
  pass captured as a golden image. Affects how cheap a second release is to add.
