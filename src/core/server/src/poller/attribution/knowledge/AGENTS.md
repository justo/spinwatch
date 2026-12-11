# Writing knowledge-base entries from source

Entries are derived by reading the source TrueNAS actually ships, not by inference.
`programs/*/` holds them; `types.ts` and `registry.ts` explain the mechanics. This
file is the *method*.

## 1. Sources

TrueNAS tags **every component repo in lockstep** with the release, so one string
checks out a consistent tree across all of them:

```bash
git clone --depth 1 --filter=blob:none --branch TS-25.10.5 https://github.com/truenas/middleware
curl -sS https://raw.githubusercontent.com/truenas/linux/TS-25.10.5/fs/nfsd/nfssvc.c
```

Current trains: **`TS-25.10.7`** (stable), **`TS-27.0.0-RC.1`** (next), **`TS-25.04.2.6`** (previous). List with
`git ls-remote --tags <repo> | grep TS-`.

Write entries only for trains **inside the support window** — current stable plus the
one before it, today 25.10 and 25.04, with 27 designed in ahead of its release. 27 is
the release numbered 26 until its RC, so a `TS-26.0.0-*` tag is a 27 pre-release.
See `docs/PLATFORM-SUPPORT.md`.

Never read a branch. `master` is unreleased, and `NAS-<ticket>-<version>` branches
look tag-shaped but move.

| Group | Repos |
|---|---|
| `truenas/` | `middleware`, `zettarepl`, `ixdiagnose`, `midcli`, `truenas_verify` |
| `platform/` | `rclone`, `restic`, `smartmontools`, `zfs` — but *how* they are invoked is in `middleware` |
| `sharing/` | `samba`, `nfs-utils`, `nfs-ganesha`, `avahi`, `netatalk`, plus `linux` for kernel threads |
| `apps/` | none, and no entries — a container reports its own image and compose identity since #172, so the UI names it without the KB. See `programs/apps/index.ts` |
| `clients/` | none. Client-side software has no TrueNAS repo; evidence is observed paths and smbd lineage |
| `spinwatch/` | this repo. Matched on the image TrueNAS's app registry reports, so it names only a registered app |

`scale-build/conf/build.manifest` lists what actually ships. **Check it before
writing an entry** — it is what proved TrueNAS ships no `plocate`.

## 2. What to look for

The KB earns its keep where the reported identity differs from the obvious name.

- **Runtime renames.** `prctl`, `PR_SET_NAME`, `set_name`, `set_thread_name`,
  `setproctitle`, `process_set_title`. These set `comm` and are invisible in docs.
  Note whether the same call also rewrites argv — Samba's `process_set_title` does
  both; middlewared's `set_cmdline` overwrites argv in place and zero-fills.
- **Truncation.** `comm` is capped at 15 chars by the kernel, and callers impose
  their own (Samba's `short_comment[16]`). Compute the truncated form; do not
  assume the full name survives.
- **Subprocess invocations.** `run([`, `Popen`, `subprocess` in `middleware` give
  the child's exact argv — evidence-grade, no live system needed.
- **Kernel threads.** Named from a struct field, often several hops away
  (`nfsd_programs[].pg_name` → `sv_name` → `kthread_create_on_node`). Empty cmdline,
  so `comm` is the only signal.
- **systemd units** in `debian/` and `plugins/service_/services/` — the cgroup anchor
  for `cgroupPath`. Check for a `Slice=` directive; without one the unit lands in
  `system.slice`.
- **Schedules and the setting that controls them** — this is what makes `advice`
  actionable rather than descriptive.

## 3. Writing an entry

One file per program in the group directory, added to that group's barrel.

- **Cite with a pinned permalink.** `source: ['https://github.com/…/blob/TS-25.10.5/…#L1381']`.
  `sourceCitesPinnedRef` fails the build on a branch link.
- **`verifiedIn` is required** on any signature carrying `source` — it is what makes
  "what needs re-checking after a release" answerable.
- **Never gate matching on version.** The probe does not know the release. Multiple
  shapes get multiple signatures; see `truenas/middlewared.ts` spanning 25.x/27.
- **Anchor on a literal** (`process`, `containerName`, `cgroupPath`). A `RegExp`
  lands in the `unanchored` tier, scanned linearly and capped at 10 — spend those
  deliberately.
- **Prefer the unit** where the software runs under one. `cgroupPath` is exact-matched
  against the canonical host path (`stages/normalize` strips the `/..` prefix the
  kernel adds when the probe reads across a cgroup namespace), so write it as the unit
  file implies: `/system.slice/<unit>.service`, unless the unit declares a `Slice=`.
  It beats `comm` on every axis that matters — no 15-char cap, no runtime rename, and
  it separates two programs sharing a binary name. It also catches forked workers,
  which inherit the service cgroup but not a useful comm or argv.
- **Pair `cgroupPath` with the comms you accept.** A cgroup identifies a process
  *tree*, not a program: anything a daemon spawns inherits its cgroup, and those
  children are frequently real other software (middlewared spawns rsync, cloud-sync
  and zettarepl into `middlewared.service`). A bare `{ cgroupPath }` asserts
  "everything under this unit is this program", which is false for any daemon that
  runs subprocesses — and the mis-claim is decided by the specificity tie-break, i.e.
  by alphabetical program id. Write `{ cgroupPath, process: [...] }` unless you have
  checked that the unit's tree contains exactly one program, and say so in a comment
  when you go bare. Leaving a stranger in the tree unrecognised is correct here;
  naming its launcher belongs to the enricher chain, not the KB.
- **Give every signature an `id`** — a kebab-case name for the shape, unique within
  the program (`cgroup-anchor`, `task-run`). The audit trail stores it, so never
  reuse a released id for a different shape; delete or reorder signatures freely.
- **Ship fixtures both ways.** `match` and `noMatch` are graded automatically; a
  `noMatch` proves the signature is not over-broad.
- **`displayName` collapses variants** onto one identity. Required when a name
  embeds variable data — Samba's per-client `smbd[<addr>]` would otherwise mint an
  identity row per client, and at exactly 15 chars the generic-name enricher
  mangles it further.
- **No inferred entries.** Every program cites a `source` or names a rig release in
  `verifiedIn`. Both carry full confidence; a program known only by convention is not
  written (#175). Never invent a citation.
- **Not yet verified?** Mark the program `// UNVALIDATED(#N):` per the root AGENTS.md
  *Unproven assumptions* rule: an open `needs:live-validation` issue and a
  `docs/CAPTURE-REQUESTS.md` row saying what to capture. It comes out when the capture lands.
- **This is a rule, not a check.** Nothing enforces it, so a deliberate exception is
  allowed — say why in the PR.
- **Some 27 daemons ship from repos that are not public and carry no `TS-` tag**
  (`truenas_zfstierd`, `truesearch`, `truenas_s3`, `truenas-file-manager`). Cite the
  middleware side at the tag (the service's `systemd_unit`), and give an identity
  observed on a rig `verifiedIn` with no `source`.

## 4. What cannot go here

The KB sees two inputs: processes reaching `stages/enrich.ts` — those doing **file
operations on a watched mountpoint** — and the journal's daemon lines
(`causes/journal.ts`, #180), matched by comm with the unit standing in for the
cgroup. A journal line carries no argv or parent, so only `process` and
`cgroupPath` signatures can fire there, and a recognised daemon is recorded under
its `displayName` — that name is how its guidance is found, so a journal-facing
program needs one. Write an entry for a daemon that only wakes drives below the
filesystem only once a journal capture shows its identity: `zed`'s comes from the
25.10.7 and 27.0.0-RC.1 rigs. Whether it ever causes a wake is still #278
(`docs/CAPTURE-REQUESTS.md` §4).

**Causes the probe names outright** (ZFS maintenance, txg sync, snapshot
create/destroy, a SMART test) are not programs either: there is nothing to
recognise. Their advice is a guidance-only entry under `guidance/`, reached by a
static id through `causes/guidance.ts` (#182). Write those the same way — pinned
`sources`, TrueNAS-aware advice — minus signatures.

**Catalog apps do not belong here either** — not because they cannot match, but
because they do not need to. Since #172 the probe reports each container's image
and its compose project/service, so the UI renders `ix-immich-pgvecto-1` as
"Immich / pgvecto" without an entry. Write one only for an app that genuinely
misreports itself, and read `programs/apps/index.ts` first.

## 5. When a release ships

Triggered by a new `TS-` tag, owned by whoever cuts the next SpinWatch release,
tracked as an issue per tag.

1. `git ls-remote --tags` to find the new `TS-` tag.
2. Re-read every path cited by an entry whose `verifiedIn` predates it.
3. Where a shape changed, **add** a signature rather than replacing — users sit on
   both trains in the support window. Append the new tag to `verifiedIn`.
4. **When a train leaves the window, delete its signatures** — gated on it actually
   dropping out of support, not on a guess about who still runs it. The middlewared
   25.x `asyncio_loop` shapes retire when 25.04 does.
5. Run `bun test src/poller/attribution/`. Adding *or removing* a signature moves
   `signatureFingerprint` and triggers a backfill on upgrade; changing prose does
   not. Both are intended.
