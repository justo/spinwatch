# Publishing SpinWatch

Work merges into `develop`, which publishes nothing. A **release** is one manual
run of the [Release workflow](../.github/workflows/release.yml) that promotes
whatever is on `develop` to `main` and publishes it.

There are two kinds, and they are the same workflow:

- **Ordinary** — leave `version` blank. Moves `edge`. Do this as often as you
  like; it only means "`edge` now points here."
- **Versioned** — set `version` to e.g. `0.2.0`. Moves `latest` instead, plus a
  version-bump commit, a version tag on both images, a git tag, and a draft
  GitHub Release. Its notes must already be in [`CHANGELOG.md`](../CHANGELOG.md)
  — see [Release notes](#release-notes).

## Cutting a release

**Actions → Release → Run workflow.** `ref` defaults to `develop`; override it to
release an older commit. Then:

| Job | What it does | If it fails |
| --- | --- | --- |
| `resolve` | Checks the ref fast-forwards `main`; if versioned, checks the notes exist and the tag does not, and commits the `VERSION` bump to a temporary `release/vX.Y.Z` branch; pins the SHA | Nothing published, `develop` untouched |
| `ci` | Tests (including the `core (e2e)` Playwright suite in Chromium), lint and dependency audits (CI calls Security) on that SHA. A manual CI run checks the same | `main` and `develop` untouched, nothing published |
| `build` | Builds both images and [boots them](#boot-check), **pushing nothing** | `main` and `develop` untouched, nothing published |
| `promote` | Fast-forwards `main` to that SHA — and, with a bump, `develop` too, in one atomic push | Neither moved; re-run |
| `publish` | Pushes `sha-<short>` plus `edge`, or `X.Y.Z` (and `latest` unless a pre-release) | `main` moved but images did not — re-run |
| `dev-tag` | Only with `move_dev_tag` ticked: copies the released images to `dev` (and `sha-<short>`) on the `-dev` packages | Release is out; re-run, or dispatch dev images |
| `tag` | Versioned only: pushes `vX.Y.Z` and drafts the release | Images are out; tag by hand or re-run |
| `cleanup` | Deletes `release/vX.Y.Z`, however the run ended | Delete it by hand, or the next run refuses |

The ordering is the point: a broken build stops the run before `main` moves, so
there is no half-released state to clean up. The commit is pinned once, after any
bump, so a merge landing on `develop` mid-run cannot change what gets released.

### Versioned releases

Set `version` to bare semver — `0.2.0`, not `v0.2.0`; the workflow rejects the
`v` prefix so the tag and the file can't drift apart.

A version with a suffix — `0.2.0-rc.1` — is a pre-release: the same run, and
the GitHub Release is marked as one. It does not move `latest`, which is only
ever a stable release.

What it does differently:

1. Writes the version to [`VERSION`](../VERSION) and commits `release: v0.2.0`
   before building, so the released commit contains its own version — the git
   tag, the `VERSION` file, and what `/api/system` reports all name the same
   thing. The commit reaches `develop` only once every gate has passed; if
   `develop` moved during the run, `promote` fails and you re-run.
2. Bakes that exact version into the core image, so the UI shows `0.2.0` rather
   than a commit SHA.
3. Tags both images `0.2.0` and moves `latest` to them; `edge` stays put.
4. Pushes the `v0.2.0` git tag, then opens a **draft** GitHub Release whose body
   is the `0.2.0` section of `CHANGELOG.md`.

Review the draft, then publish it. Nothing downstream depends on you publishing
it; the images are already out. Publishing is the announcement, not the
mechanism.

### Release notes

[`CHANGELOG.md`](../CHANGELOG.md) is the changelog, and the GitHub Release is a
copy of one section of it. Notes are written **once per release, not per PR**:
before running the workflow, a pull request to `develop` adds a section headed
`## 0.2.0 — <date>`. `resolve` refuses a version with no section, so a release
cannot go out without notes, and they are reviewed like any other change.

Drafting the section is the **`release-notes` skill** (`/release-notes 0.2.0`):
it reads what merged since the last tag and writes for someone running
SpinWatch, not for someone reading the diff. `scripts/changelog-section.sh
0.2.0` prints a section, which is exactly what the workflow publishes.

### Boot check

Every image build — release or dev — starts what it built before anything is
pushed ([`scripts/boot-check.sh`](../scripts/boot-check.sh)): `core` must answer
`/health` on an empty database, and `probe` must serve `/health` on its socket.
The probe gets no privileges on a runner, so that is its diagnostic mode: it
proves the binary and entrypoint start, not that it can read a drive. That part
is the rig rehearsal (#484). Run it locally with
`scripts/boot-check.sh core <image>`.

### If `resolve` fails the fast-forward check

`main` has commits `develop` doesn't. Merge `main` into `develop`, push, re-run.
This shouldn't happen unless something was committed to `main` directly.

## One-time setup

The GHCR packages do not exist until the first publish, and because this
repository is private they are created **private**, inheriting its visibility.
A private package cannot be pulled by the NAS without registry credentials, and
the failure presents as a confusing `not found` rather than a permission error.

So, after the first successful release: open each package under
**Profile → Packages**, and set **Package settings → Change visibility → Public**.
Do this for `probe` and `core`. It is a one-time step; later releases keep the
visibility already set.

## Images

Two packages:

- `ghcr.io/justo/spinwatch/probe`
- `ghcr.io/justo/spinwatch/core`

Tags per image:

| Tag | Moves? | When | Use |
| --- | --- | --- | --- |
| `latest` | Yes | Stable versioned releases | What the NAS tracks by default |
| `edge` | Yes | Ordinary releases | Following `develop` between versions |
| `sha-<short>` | No | Every release | Pinning and rollback |
| `X.Y.Z` | No | Versioned releases | Pinning to a known version |

`latest` and `edge` are the only tags that move, and moving them is the entire
mechanism by which a redeploy picks up a release: set `SPINWATCH_TAG=edge` to
follow every release, or leave it unset for stable ones. A pre-release moves
neither. There are deliberately no `X.Y` / `X` tags:
those exist so a deployment can follow a version line without naming a version,
and nothing here needs that — a catalog install pins an exact version.

[`images.yml`](../.github/workflows/images.yml) does the building, but does not
decide when to publish — it has no push trigger, and `release.yml` calls it. A
`git push` to `main` therefore publishes nothing; the Release workflow is the
only path to `latest` and `edge`. You can also dispatch `images.yml` directly to build a
branch and check the Dockerfiles still work, which publishes nothing.

Releases run one at a time (a `concurrency` group that queues rather than
cancels — cancelling mid-release could advance `main` with no images behind it).

## Where the version lives

[`VERSION`](../VERSION) at the repo root is the source of truth. It changes only
in a `release: vX.Y.Z` commit written by a versioned release — never by hand.

The core service reports it via `/api/system`
(`src/core/server/src/routes/api/system.ts`), baked in at build time:

| Build | Reports | Meaning |
| --- | --- | --- |
| Versioned release | `0.2.0` | Exactly this release |
| Ordinary release | `0.2.0+abc1234` | 0.2.0 plus unreleased commits |
| Dev image, `task infra:deploy` | `0.2.0+abc1234` | Whatever `VERSION` reads on that branch, plus the commit |
| Anything else that passes no version | `0.0.0-dev` | The image's own fallback |

`SPINWATCH_COMMIT` carries the short SHA alongside, matching the image's
`sha-<short>` tag — that pairing is the precise handle regardless of version.

## Deploying to the NAS

See [the README](../README.md#install). In short: TrueNAS pulls
from GHCR, and you redeploy from the Apps UI to pick up a new build.

### Which compose file the app actually runs

A Custom App set up with `include:` runs the file at that path on the NAS, and
`deploy.sh` overwrites that file on every deploy. So the app tracks whatever
`infra/docker-compose.yml` says — including its `image:` lines.

That matters because `infra/docker-compose.yml` is the **GHCR-facing** file:
`pull_policy: always` against `ghcr.io/justo/spinwatch/*`. It is the right file
for a published deployment and the wrong one for the local-build path, where
`deploy.sh` has just `docker load`ed `spinwatch-*:latest` under different names.
`infra/docker-compose.local.yml` exists to redirect exactly that — local tags,
`pull_policy: never` — and `deploy.sh` ships it to the NAS, but nothing applies
it unless the app's `include` names it. `include.path` takes a list, where the
first entry is the base and the rest are overrides:

```yaml
include:
  - path:
      - <remote-dir>/docker-compose.yml
      - <remote-dir>/docker-compose.local.yml
name: spinwatch
```

With only the first path listed, a redeploy pulls from GHCR regardless of what
was loaded locally — and if the image has never been published, GHCR answers
`denied`, which is indistinguishable from the package merely being private.

Two ordering traps follow, and they compound with a rename:

- Renaming an image in `infra/docker-compose.yml` re-points the app at a name
  that does not exist on GHCR yet.
- The Release workflow only builds what is a fast-forward of `main`, so the new
  name cannot be published until the rename has landed there.

So sequence a rename as: land it → release → set the new package public. On the
local-build path, add the `local.yml` override to the app's `include` and the
question does not arise.

## Rolling back

Set `SPINWATCH_TAG` to the `sha-<short>` (or `X.Y.Z`) tag of a known-good build
and redeploy. This pins both images; unset it to return to tracking `latest`.
For a rollback across the eBPF cutover, use the older build's Compose YAML with
the pre-upgrade database backup. The old capture needs the mounts in that YAML.

The same pair runs a branch build on a test host: dispatch
[**Deploy dev images**](../.github/workflows/dev-image.yml) with the branch,
then set `SPINWATCH_PACKAGE_SUFFIX=-dev` and
`SPINWATCH_TAG=dev`. `dev` moves to every dispatch, whichever branch it built, so
a redeploy picks up the latest one; set a `sha-<short>` from the run summary
instead to pin. `-dev` packages never carry `latest`, `edge` or a version, so the tag is
required there. To put a release on that host, tick `move_dev_tag` on the Release
run: `dev` then points at the exact released image.

**Caveat: the database only moves forward.** Migrations are forward-only, so an
older image meets whatever schema the newer one left behind, and roll back past a
`DROP COLUMN` and the older build would query something that no longer exists.
Since #192 an older build refuses any newer schema outright, and a rollback goes
through the backup the upgrade took:

- **Backup before migrating.** When a boot has migrations to apply to a database
  that already has some applied, core first snapshots it (`VACUUM INTO`) to
  `backups/pre-migrate-<from-schema>-<timestamp>.db` beside the database, where
  `<from-schema>` is the highest migration the file had recorded, zero-padded. A
  fresh database or one already up to date takes none. If the snapshot fails, the
  boot fails rather than migrate without one. Pending migrations apply in one
  transaction, and the copy is kept only once they all succeed: a failed
  migration leaves both the database and `backups/` as they were.
- **The two most recent copies are kept.** Pruning goes by when a copy was
  taken, so the copy from the upgrade just made — the way back to the version it
  came from — is always kept, as is the most recent one at any other schema. A
  later copy at the same schema replaces the earlier one (same restore point, more
  history).
  No build's other backup pruning touches the `pre-migrate-` prefix.
- **Refusal on a newer schema.** If the database records a migration this build
  does not know, core logs one error and exits without touching anything. The
  message names the most recently taken copy this build can read, with the
  restore steps, or says there is none.

To roll back across a release that migrated: stop the app, set `SPINWATCH_TAG` to
the older tag, start it, and follow the error it logs. That is: move
`spinwatch.db`, `spinwatch.db-wal` and `spinwatch.db-shm` aside (they are the only
copy of the newer data), copy the named `pre-migrate-*` file to `spinwatch.db`, and
start again. Copy, don't move: the backup stays.
Anything recorded since the upgrade is lost. Going back to the newer image instead
needs no restore. A rollback across an additive-only stretch also trips the
refusal; the same restore applies. Builds before #192 have no refusal at all.

**Nothing rolls back past the migration squash.** Migrations 1–31 were collapsed
into `schema.sql`, so a database created by that build records only migration 1
and an older image would try to replay 2–31 over a schema that already has them.
Restore a backup taken on the older build instead.

## Verifying

- Confirm the `Release` run succeeded — its summary lists the commits released
  and the tags published.
- `/api/system` should report the commit SHA matching the image you deployed.

## Choosing a version number

Loosely [semver](https://semver.org/), read as a signal to people rather than a
compatibility contract for machines — nothing consumes SpinWatch as a dependency,
and a catalog install pins an exact version rather than a range.

| Bump | For | Frequency |
| --- | --- | --- |
| **MAJOR** | Significant changes to the app — a redesign, a reworked core capability | Rare |
| **MINOR** | Ordinary features | Most releases |
| **PATCH** | Fixes | Common |

Deliberately *not* tied to the database schema. Migrations run automatically and
are forward-only, so schema changes are routine rather than headline news; the
thing worth saying about them belongs in the release body, not in a digit. If a
release can't be rolled back past — see [Rolling back](#rolling-back) — say so
there.
