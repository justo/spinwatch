# Refactoring plan: moving to the TrueNAS platform API

Companion to `2026-08-28-truenas-platform-integration-research.md`, which says
*what* the platform offers. This says what in **our** tree changes, gets deleted,
or is already wrong. Tracked as #241 under epic #224.

Every deletion is gated on its replacement being live and validated on real
hardware (#5, #148). Ordering matters: each row is its own commit, so a
regression stays bisectable.

---

## 1. Delete

| What | Where | Replaced by | Gated on |
|---|---|---|---|
| `Blkid()`, `BlkidVersion()`, `blkidCmd`, `parseBlkidOutput` | `hostcmd`, `drives/pool.go` | `disk.query` | #231 |
| The `blkid` preflight check | `preflight.go:169` | platform reachability check | #231 |
| `ZfsMount()` and the `zfs`/`zpool` **≥ 2.3.0 floor** | `hostcmd`, `preflight.go:157,163` | `zfs.resource.query` | #234 — **25.10+ only, deferred** |
| `ZfsVersion()`, `ZpoolVersion()` | `hostcmd` | version floor is gone with them | #234 |
| `events/attribution/resolver.go` + `DOCKER_SOCKET` + the compose mount | probe | `app.query` | #232 |
| `smartd` from the journal unit list | `internal/journal/`, `causes/journal.ts` | doesn't exist on any supported release | #228 |
| `privileged: true` | `infra/docker-compose.yml` | explicit caps + device rules | #148 |
| The open-auth branch in `initAuth` | `core/src/auth/index.ts` | mandatory auth | #243 |
| middlewared 25.x KB signatures | `knowledge/programs/truenas/middlewared.ts` | single-shape recognition | #233, **only when 25.04 leaves the support window** |

### Two that need care

**`blkid` is the only discovery that survives a wedged `middlewared`.** Decision
taken (#241): rely on the platform rather than maintain a competing
implementation — pool changes are rare. The debt that buys is two obligations,
both on #231: cache the last-known-good table and serve it with a staleness
marker, and make the failure *legible* rather than an empty dashboard.

**The `zpool status` poller stays (decided on #227, 2026-10-18).** The zevent
stream gives exact edges but not "still running", and a follower that tracks
state can get stuck where a poll self-heals next tick. The two run side by side,
and the poller shares its read with `/pools`.

## 2. Do **not** delete

Stated explicitly so nobody gets carried away during the cleanup.

- **`internal/zfs/`'s `zpool status` poller.** The zevent stream complements it
  (#227); see "Two that need care" above.
- **`smartctl` and its bundled, pinned binary.** openSeaChest cannot replace it —
  no JSON, no `--nocheck=standby` equivalent, and its own SCSI branch documents
  removing a probe that was changing drive power state. See #20.
- **`mountinfo_linux.go`'s `/proc/self/mountinfo` watch.** #234 swaps the
  *lookup*, not the *trigger*. The kernel signal is cheaper and faster than
  polling middleware.
- **`nsenter` / `hostcmd` itself.** Still needed for `journalctl`, `hdparm -y`,
  `zpool events`, `smbstatus`, `openSeaChest`. The API removes some host
  binaries, not the mechanism — and `boundary_test.go` stays the guard.
- **The knowledge base.** Attachments (#235) give per-*system* identity; the KB
  gives per-*program* meaning and advice. They compose.
- **DB-backed `sw_…` API keys, argon2 hashing, the HMAC session cookie, the
  `auth_state` secret's import/reset protection, the login rate limiter.** All of
  #31's machinery survives mandatory auth — only the "runs open" branch goes.

## 3. Update — code

| File | Change |
|---|---|
| `internal/preflight/` | Drop the zfs/zpool version floor and the blkid check. Add the platform connection as a new check *class* — its package doc currently scopes itself to "only what the host supplies", which stops being true. Platform failure should route to setup (#243), not diagnostic mode: the remedy is a key, not a host fix |
| `internal/hostcmd/hostcmd.go` | The package doc's binary table is the canonical list and will be wrong. Add `zpool events`, `smbstatus`, `openSeaChest`; remove `blkid`, `zfs mount` |
| `internal/server/server.go` | New `POST /platform/credentials`; `/info` gains platform reachability + auth state + detected capabilities |
| `src/probe/openapi.yaml` | New route, changed `/info`. Doc-only today, which is exactly the drift #26 exists to fix — the API surface is about to grow, so #26 gets more valuable, not less |
| `src/poller/probe-client.ts` | New endpoints; push credentials on save and on probe reconnect |
| `src/routes/api/maintenance.ts` | Remove the "deliberately does not require auth" carve-out. Keep every CSRF control — they defend against different things |
| `src/auth/index.ts` | Mandatory auth, DB-backed admin account, `AUTH_RESET` |
| `src/poller/attribution/causes/journal.ts` | Drop `smartd`; recognise the `midclt call disk.smart_test` cron shape instead (#228) |
| `scripts/seed-demo.ts`, `task dev` | **Seed an admin account.** Nothing in `Taskfile.yml`, `scripts/`, `.agents/skills/` or the seed script sets credentials today, so mandatory auth silently breaks `task dev` and the `screenshot-app` skill |
| `infra/docker-compose.yml` | Remove `privileged: true` and the docker.sock mount; add `extra_hosts: host.docker.internal:host-gateway`, block **and character** device rules, platform env vars |
| `.env.example` | Remove "leave unset to run OPEN"; add `AUTH_RESET`, `PLATFORM_HOST`, `PLATFORM_API_KEY`, `PLATFORM_TLS_SKIP_VERIFY` |
| `knowledge/AGENTS.md` | Add the signature **retirement** step for when a train leaves the support window (#233). Keep "never gate matching on version" — still true |

## 4. Update — docs

| File | What's wrong after the migration |
|---|---|
| `README.md` | **Features** names `smartd` as a wake source. **Architecture** says discovery uses `blkid` and requires "OpenZFS 2.3.0+". **Security** describes the Docker socket mount and `privileged`. **Quick start** documents the open mode |
| `docs/REQUIREMENTS.md` | *Watch path auto-discovery* and *Drive discovery* both specify `blkid` + `zfs mount -j`, including the "pool changes require an app restart" limitation — which this work removes. Probe API section needs the new route |
| `docs/AUTH.md` | ✅ rewritten |
| `docs/PLAN.md` | Phase 1 status line reads "smartctl, fanotify, blkid/zfs pool discovery" |
| `docs/SPECS-BUILDTIME-DB.md` | The parked hdddb question (§5) lands here |
| `src/probe/CLAUDE.md` | Key-files table describes `drives/pool.go`, `internal/zfs/` and the hostcmd contract in detail — all change |
| `src/core/server/CLAUDE.md` | Env-var table (auth is no longer "enforced only when set"); the `maintenance.ts` row states the carve-out being removed; the auth paragraph |

### Already stale, unrelated to this work

**`docs/PROBE-STANDALONE.md`** documents `GET /health` as returning "buffer
stats, watch paths". #88 moved those to `/info` and made `/health` a bare 200
with an empty body. Worth its own small fix rather than folding into this.

**`docs/CONTEXT.md` needs no changes and is worth reading** — it independently
recorded three things this research confirmed from source: the system dataset
keeping pools awake, SMART tasks moving to cron in 25.10, and Exos drives
needing EPC rather than APM. It is the closest thing we have to a prior
validation of #225, #228 and #238.

## 5. Parked

**hdddb vs. openSeaChest.** `docs/SPECS-BUILDTIME-DB.md` describes a build-time
copy of smartmontools' `drivedb.h`, extended with our power-management
annotations, whose job is to *predict* a drive's capabilities from its model
string. If `openSeaChest --showEPCSettings` reads the real timers per drive
(#238), the static database's claim shrinks to: drives openSeaChest cannot
reach, "your timer differs from this model's default" comparisons, and
pre-purchase guidance. Still possibly worth it — but a smaller claim than when
it was specified, and worth deciding deliberately rather than by inertia.
Deliberately not decided here. See #17.

## 6. Net effect on the container

```yaml
# before                          # after
privileged: true                  # (removed)
cap_add: [SYS_ADMIN, SYS_RAWIO]   cap_add: [SYS_ADMIN, SYS_RAWIO]
device_cgroup_rules:              device_cgroup_rules:
  - 'b *:* rwm'                     - 'b *:* rw'    # mknod unused
                                    - 'c *:* rw'    # /dev/zfs, /dev/sg* — NEW
pid: host                         pid: host
cgroup: host                      cgroup: host
volumes:                          volumes:
  - /mnt:/mnt:ro                    - /mnt:/mnt:ro
  - /dev:/dev                       - /dev:/dev
  - /var/run/docker.sock:...:ro   # (removed)
                                  extra_hosts:
                                    - "host.docker.internal:host-gateway"
```

One fewer root-equivalent socket than today, no new mounts, ~35 capabilities
dropped, and seccomp confinement restored. The credential that replaces
docker.sock's function is `READONLY_ADMIN` and cannot write.
