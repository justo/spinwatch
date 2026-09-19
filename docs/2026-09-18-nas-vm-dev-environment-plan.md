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

One Azure `D4as_v7` (4 vCPU / 16 GiB, AMD EPYC Turin), nested virtualization, running
one TrueNAS SCALE 25.10 guest.

**All three major clouds now offer nested virtualization on ordinary VMs.** Checked
2026-09-19:

| | 4 vCPU / 16 GiB | On-demand | Spot | How it is enabled |
|---|---|---|---|---|
| **Azure** | `D4as_v7` | **$0.182** | **$0.0353** | a property of the size; nothing to turn on |
| GCP | `n4-standard-4` | $0.181 | $0.0703 | `--enable-nested-virtualization` at create |
| AWS | `m8i.xlarge` | $0.2117 | $0.096 | C8i/M8i/R8i only, all commercial regions |

Azure and GCP are within half a percent on demand, and AWS is ~16% above both. The
separation is on **spot**, where Azure is half GCP's price and under 40% of AWS's — and
spot is the likely second move here, because the usage ceiling under *Cost* is what
breaks the budget first. That is the whole of the case for Azure; it is a narrow win
over GCP, not a structural one, and if there is an existing account or free credits on
another cloud that consideration should outrank this table.

Constraints worth knowing on the other two: GCP excludes E2, memory-optimized, Arm, and
AMD machine types except N4D, so the choice there is an Intel family. AWS does not
support this on Graviton, and restricts L1 to KVM or Hyper-V.

`D4as_v7` over the Intel `D4s_v7` on price: both document nested virtualization as
supported, and at eastus list prices the AMD part is $0.182/hr against $0.265/hr — 46%
more for the Intel one, for no property this rig needs. It is also the same on-demand
price as the previous-generation `D4as_v6` and slightly cheaper on spot, so there is no
reason to stay a generation back.

The v7 series GA'd in May 2026, so regional availability is narrower than v6. Check the
intended region first; `D4as_v6` is the drop-in fallback at identical on-demand cost.

Deliberately the **non-`d`** variant. `Dadsv7` adds a local NVMe temp disk which looks
attractive for holding qcow2 golden images, but it is ephemeral and wiped on deallocate —
exactly the wrong property for the thing that must survive the VM being stopped. Golden
images go on a managed data disk.

One host-image constraint that comes with v7: the series is **NVMe-only and Generation 2
only**, and an OS image without NVMe support fails to boot. Ubuntu 24.04 satisfies both,
and the TrueNAS guest is unaffected either way — it sees virtio from our own QEMU, not
Azure's storage stack.

On-demand, deallocated when idle — not spot, at least initially. Spot is $0.0353/hr
against $0.182/hr on demand, so it is about 5× cheaper, but it buys eviction mid-session,
which is a bad trade while the rig is new. Revisit once the workflow is boring; see the
usage ceiling under *Cost*, which is what would force the question.

Prices above are from the Azure retail price API for eastus, Linux, and will differ by
region. Third-party aggregators disagree with the API by enough to matter — one quoted
~$0.118/hr for a size the API prices at $0.182 — so the API is the source of truth
here.

Sizing sanity check: OpenZFS's own CI runs its test VMs at 4 vCPU / 12 GB.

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
assumes.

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
| `D4as_v7` on-demand (eastus, Linux) | $0.182/hr |
| ~60 hrs/month | ~$10.90 |
| 64 GB managed disk (persists while deallocated) | ~$5/month |
| **All-in at 60 hrs** | **~$16/month** |
| **Target** | **under $20/month while actively working** |

That fits, but with less headroom than it first looks: the disk bills whether or not the
VM runs, so the on-demand ceiling is roughly **82 hours a month** before the $20 target
breaks. Past that the choice is spot (same hours for about $2 of compute, at the cost of
eviction) or a higher budget. Worth knowing before the first month rather than after.

Guardrails: `az vm auto-shutdown` (a daily stop-deallocate, which is what actually ends
compute billing), plus a Cost Management budget alert on the resource group. The
realistic failure mode is a session ending with the VM still running, and auto-shutdown
is the backstop for it rather than anything the agent has to remember.

Service principal scoped Contributor on one resource group. Credentials live in session
secrets, never the repo.

## Exit criteria

Phase 1 is done when:

1. An agent session can provision, start, stop and delete the VM through the Azure API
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
  `ubuntu-24.04` runners, which suggests yes. If so a free CI tier exists and the Azure
  box becomes purely interactive, pushing the bill well down. Worth a ten-minute test
  before committing to the sizing above.
- Does TrueNAS install cleanly under nested KVM on Azure, and how much of the install is
  automatable versus a one-time manual pass followed by a golden image?
