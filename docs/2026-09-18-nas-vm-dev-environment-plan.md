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

One cloud VM with nested virtualization, running one TrueNAS SCALE 25.10 guest.

What the rig needs, independent of provider:

| | |
|---|---|
| Instance | 4 vCPU / 16 GiB, nested virtualization |
| Boot disk | 64 GB general-purpose SSD |
| Guest | one TrueNAS SCALE 25.10 VM, 8 GiB |
| Billing mode | on-demand, stopped when idle |

The size is chosen for comfort rather than as a floor: an 8 GiB guest plus host overhead
rounds up to 16 GiB, and 4 vCPU leaves room for the ~10% that nested virtualization
costs. A 2 vCPU / 8 GiB instance would probably work and would halve compute; worth
measuring once the rig is boring, and a bad idea during bring-up, when resource
starvation and real failures look alike.

Instance size is a per-session choice, not a standing one. Everything persistent lives on
the disk, so a session needing two guests, or a second concurrent rig, is a different
instance size or a second instance at create time. Nothing here forecloses that.

Golden images live on the persistent boot disk, never on ephemeral local storage, which
is wiped when the instance stops — exactly the wrong property for the thing that has to
survive the instance being stopped.

On-demand rather than spot, at least initially. Spot is roughly 2–5× cheaper depending on
provider, but it buys eviction mid-session, which is a bad trade while the rig is new.
Revisit once the workflow is boring; the usage ceiling under *Cost* is what would force
the question.

Nothing above the provisioning layer is provider-specific. Instance creation, disk
lifecycle and the access path are; libvirt, the qcow2 golden images, the topology and both
deploy paths are ordinary Linux and move unchanged. The per-provider resources below exist
so a move is a scripting exercise rather than a research one.

Prices are published rates, not billing-API figures, and were checked 2026-09-19. Confirm
in the console before the first month closes.

#### AWS — Phase 1 provider

| | |
|---|---|
| Instance | `m7i.xlarge` — 4 vCPU / 16 GiB |
| Price | $0.202/hr on-demand · $0.091/hr spot |
| Nested virtualization | `--cpu-options "NestedVirtualization=enabled"` on `run-instances`; `modify-instance-cpu-options` on a stopped instance |
| Supported families | C7i/M7i/R7i/I7i, C8i/M8i/R8i. Not Graviton. L1 must be KVM or Hyper-V |
| Boot disk | 64 GB gp3 — ~$5.12/month, 3000 IOPS and 125 MB/s included |
| Snapshot | ~$0.05/GB-month, incremental |
| Shell access | SSM Session Manager — HTTPS, no inbound ports, no bastion |
| Credentials | IAM principal scoped to this project's resources |
| Idle guard | CloudWatch alarm on low CPU with an EC2 stop action; AWS Budgets alert |

#### GCP

| | |
|---|---|
| Instance | `n4-standard-4` — 4 vCPU / 16 GiB |
| Price | $0.1814/hr on-demand · $0.0703/hr spot |
| Nested virtualization | `--enable-nested-virtualization` at create |
| Family constraint | excludes E2, memory-optimized, Arm, and every AMD family except N4D — so an Intel family |
| Boot disk | 64 GB Hyperdisk Balanced — ~$3.84/month |
| Snapshot | ~$0.026/GB-month |
| Shell access | IAP TCP forwarding — HTTPS, no inbound ports |
| Credentials | service account scoped to one project |
| Idle guard | `--max-run-duration` with `--instance-termination-action=DELETE`; instance schedule; Cloud Billing budget alert |

#### Azure

| | |
|---|---|
| Instance | `D4as_v7` — 4 vCPU / 16 GiB |
| Price | $0.182/hr on-demand · $0.0353/hr spot |
| Nested virtualization | a property of the size; nothing to enable |
| Host image constraint | v7 is NVMe-only and Generation 2 only; the host image must support NVMe |
| Boot disk | 64 GiB Standard SSD (E6) — $4.80/month. **Billed in size tiers, not per GB**: 65 GiB lands on E10 and doubles the price |
| Snapshot | ~$0.05/GB-month, incremental |
| Shell access | Azure Bastion |
| Credentials | service principal scoped to one resource group |
| Idle guard | `az vm auto-shutdown` (stop-deallocate); Cost Management budget alert |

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

ssh from agent sessions and from a laptop, over a whitelisted hostname. No tunnelling
service — with an egress allowlist a public host is directly reachable, and the machinery
those exist to work around is unnecessary.

**Unresolved:** whether ssh survives the agent proxy's TLS re-termination. Outbound
port 22 is currently blocked and the proxy reports `gitSshRewrite: true`, which
suggests the path is built for TLS specifically. Mitigation if it does not work: run
sshd on 443. This costs nothing and can simply be the default, which is what this plan
assumes. The provider's own HTTPS shell is the second fallback and needs no inbound port
at all — SSM Session Manager on AWS, IAP TCP forwarding on GCP.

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

On AWS, the Phase 1 provider:

| | |
|---|---|
| `m7i.xlarge` on-demand | $0.202/hr |
| ~60 hrs/month | ~$12.12 |
| 64 GB gp3 (bills while the instance is stopped) | ~$5.12/month |
| **All-in at 60 hrs** | **~$17.24/month** |
| **Target** | **under $20/month while actively working** |

That fits, but barely: the disk bills whether or not the instance runs, so the on-demand
ceiling is roughly **73 hours a month** before the $20 target breaks. Past that the choice
is spot (the same hours for about $5 of compute, at the cost of eviction) or a higher
budget. Worth knowing before the first month rather than after.

The disk is the other lever if that ceiling binds. Volumes bill on provisioned size,
snapshots on consumed blocks — so deleting the volume between sessions and recreating it
from a snapshot (~$0.05/GB-month, so ~$1.50 for a ~30 GB image) trades a few minutes of
restore latency for most of the fixed cost. Not worth doing on day one; worth knowing it
is there. It is also what makes a second concurrent rig cheap, since the snapshot is then
the shared master and the volumes are per-session.

Guardrails: a CloudWatch alarm on sustained low CPU with an EC2 stop action, and an AWS
Budgets alert. The realistic failure mode is a session ending with the instance still
running, and the alarm is the backstop for it rather than anything the agent has to
remember.

An IAM principal scoped to this project's resources, not an account-wide credential.
Keys live in session secrets, never the repo.

## Exit criteria

Phase 1 is done when:

1. An agent session can provision, start, stop and delete the VM through the AWS API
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
  `ubuntu-24.04` runners, which suggests yes. If so a free CI tier exists and the cloud box
  becomes purely interactive, pushing the bill well down. Worth a ten-minute test before
  committing to the sizing above.
- Does TrueNAS install cleanly under nested KVM on the chosen provider, and how much of
  the install is automatable versus a one-time manual pass followed by a golden image?
