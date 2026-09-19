# A cloud TrueNAS dev environment — Phase 1 plan

Status: proposal, for review.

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

### Host

One GCP `n4-standard-4` (4 vCPU / 16 GiB), nested virtualization, running one TrueNAS
SCALE 25.10 guest.

**All three major clouds now offer nested virtualization on ordinary VMs.** Checked
2026-09-19:

| | 4 vCPU / 16 GiB | On-demand | Spot | How it is enabled |
|---|---|---|---|---|
| **GCP** | `n4-standard-4` | **$0.1814** | **$0.0703** | `--enable-nested-virtualization` at create |
| AWS | `m7i.xlarge` | $0.202 | $0.091 | `NestedVirtualization` CPU option at launch |
| Azure | `D4as_v7` | $0.182 | $0.0353 | a property of the size; nothing to turn on |

GCP is the pick. It is cheapest or near-cheapest on every recurring line — compute, spot,
disk and snapshots — and enablement is one create-time flag. Azure leads on spot alone
and on nothing else; AWS is ~11% above GCP on demand.

The table is close enough that it is not really what decides it. GCP and AWS are both
already in use at the company and the operational familiarity transfers; Azure is not.

The lock-in that follows is shallow by design. What is provider-specific here is instance
creation, disk lifecycle and the access path. The rig itself — libvirt, the qcow2 golden
images, the topology, the deploy paths — is ordinary Linux and moves unchanged. Switching
to AWS later is a day of scripting, not a redesign.

Machine family constraint: GCP's nested virtualization excludes E2, memory-optimized, Arm,
and every AMD family except N4D, so the choice is an Intel family and N4 is the natural
4 vCPU / 16 GiB fit. For reference, AWS supports it on C7i/M7i/R7i and C8i/M8i/R8i but not
on Graviton, and restricts the L1 hypervisor to KVM or Hyper-V.

Golden images live on the persistent boot disk, never on Local SSD. Local SSD is wiped
when the instance stops, which is exactly the wrong property for the thing that has to
survive the instance being stopped.

On-demand, stopped when idle — not spot, at least initially. Spot is $0.0703/hr against
$0.1814/hr, so roughly 2.6× cheaper, but it buys eviction mid-session, which is a bad
trade while the rig is new. Revisit once the workflow is boring; the usage ceiling under
*Cost* is what would force the question.

Figures here come from published pricing rather than a billing API, and two sources
disagreed on GCP disk rates by ~40%. Confirm in the console before the first month closes
— the ranking is safe, the totals may move a dollar or two.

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

### Access

ssh from agent sessions and from a laptop, over a whitelisted hostname. No IAP or
Tailscale — with an egress allowlist, a public host is directly reachable and the
tunnelling machinery those solved for is unnecessary.

**Unresolved:** whether ssh survives the agent proxy's TLS re-termination. Outbound
port 22 is currently blocked and the proxy reports `gitSshRewrite: true`, which
suggests the path is built for TLS specifically. Mitigation if it does not work: run
sshd on 443. This costs nothing and can simply be the default, which is what this plan
assumes. IAP TCP forwarding is the second fallback — it tunnels over HTTPS and needs no
inbound port at all — and is now native to the chosen provider rather than a reason to
choose one.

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

## Cost

| | |
|---|---|
| `n4-standard-4` on-demand | $0.1814/hr |
| ~60 hrs/month | ~$10.88 |
| 64 GB Hyperdisk Balanced (bills while the VM is stopped) | ~$3.84/month |
| **All-in at 60 hrs** | **~$14.72/month** |
| **Target** | **under $20/month while actively working** |

That fits, but with less headroom than it looks: the disk bills whether or not the VM
runs, so the on-demand ceiling is roughly **89 hours a month** before the $20 target
breaks. Past that the choice is spot (the same hours for about $4 of compute, at the cost
of eviction) or a higher budget. Worth knowing before the first month rather than after.

The disk is also the lever if that ceiling starts to bind. Disks bill on provisioned size,
snapshots on consumed blocks — so deleting the disk between sessions and recreating it
from a snapshot (~$0.026/GB-month, so under $1 for a ~30 GB image) trades a few minutes of
restore latency for most of the fixed cost. Not worth doing on day one; worth knowing it
is there.

Guardrails: `--max-run-duration` with `--instance-termination-action=DELETE` on the
instance, an instance schedule for a daily stop, and a Cloud Billing budget alert on the
project. The realistic failure mode is a session ending with the VM still running, and
the run duration is the backstop for it rather than anything the agent has to remember.

A service account scoped to one project, not an org-wide credential. Keys live in session
secrets, never the repo.

## Exit criteria

Phase 1 is done when:

1. An agent session can provision, start, stop and delete the VM through the GCP API
   without human involvement.
2. `zpool status` on the guest shows the full topology, and `midclt call pool.query`
   agrees with it.
3. `task infra:deploy` puts a locally built image on the guest and SpinWatch serves its
   UI against real pools.
4. One fixture derived from guest output is committed to `test/hostsim/testdata/` and a
   test consumes it.

Criterion 4 is the real one. The rest is plumbing.

## Open questions

- ssh through the agent proxy (above). Assumed worked around by sshd on 443.
- Do GitHub-hosted runners expose `/dev/kvm`? OpenZFS boots full KVM VMs on stock
  `ubuntu-24.04` runners, which suggests yes. If so a free CI tier exists and the GCP box
  becomes purely interactive, pushing the bill well down. Worth a ten-minute test before
  committing to the sizing above.
- Does TrueNAS install cleanly under nested KVM on GCP, and how much of the install is
  automatable versus a one-time manual pass followed by a golden image?
