# Publishing SpinWatch

Work merges into `develop`, which publishes nothing. A **release** is one manual
run of the [Release workflow](../.github/workflows/release.yml) that promotes
whatever is on `develop` to `main` and publishes it as `latest`.

## Cutting a release

**Actions → Release → Run workflow.** The `ref` input defaults to `develop`;
override it to release an older commit. Then:

| Job | What it does | If it fails |
| --- | --- | --- |
| `resolve` | Pins the exact SHA and checks it fast-forwards `main` | Nothing has happened |
| `build` | Builds both images, **pushing nothing** | `main` is untouched, no images published |
| `promote` | Fast-forwards `main` to that SHA | `main` is untouched |
| `publish` | Pushes `latest` + `sha-<short>` | `main` has moved but images did not — re-run |

The point of that ordering is that a broken build stops the run before `main`
moves, so there is no half-released state to clean up. The commit is resolved
once in `resolve`, so a merge landing on `develop` mid-run cannot change what
gets released.

Releasing is safe to do as often as you like — every PR, or every third. It only
means "`latest` now points here."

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
Do this for `probe` and `web`. It is a one-time step; later releases keep the
visibility already set.

## Images

Two packages:

- `ghcr.io/justo/spinwatch/probe`
- `ghcr.io/justo/spinwatch/web`

Each release produces two tags per image:

| Tag | Moves? | Use |
| --- | --- | --- |
| `latest` | Yes — on every release | What the NAS tracks by default |
| `sha-<short>` | No — one per commit | Pinning and rollback |

[`images.yml`](../.github/workflows/images.yml) does the building, but does not
decide when to publish — it has no push trigger, and `release.yml` calls it. A
`git push` to `main` therefore publishes nothing; the Release workflow is the
only path to `latest`. You can also dispatch `images.yml` directly to build a
branch and check the Dockerfiles still work, which publishes nothing.

Releases run one at a time (a `concurrency` group that queues rather than
cancels — cancelling mid-release could advance `main` with no images behind it).

## Where the version lives

- The web service reports `SPINWATCH_VERSION` via `/api/system`
  (`ts/web/src/routes/api/system.ts`).
- CI builds set it to `0.0.0-main`, with `SPINWATCH_COMMIT` carrying the commit
  SHA — that SHA is the real traceability handle, and it matches the image's
  `sha-<short>` tag.
- Local builds via `task infra:deploy` set both from `deploy.sh` (defaulting to
  `0.0.1` / `dev`), wired through `infra/docker-compose.build.yml`.

## Deploying to the NAS

See [the README](../README.md#deploying-to-truenas-scale). In short: TrueNAS pulls
from GHCR, and you redeploy from the Apps UI to pick up a new build.

## Rolling back

Set `SPINWATCH_TAG` to the `sha-<short>` tag of a known-good commit and redeploy.
This pins both images; unset it to return to tracking `latest`.

## Verifying

- Confirm the `Release` run succeeded — its summary lists the commits released
  and the tags published.
- `/api/system` should report the commit SHA matching the image you deployed.

## Adding versioned releases later

Today every release is `latest` + `sha-<short>`, and `SPINWATCH_VERSION` is a
flat `0.0.0-main`. Adding semver on top is a small change to `images.yml`: take a
`version` input, add `type=semver` tag rules, and have `release.yml` pass a tag
when one is given. The build/promote/publish ordering does not need to change.

Worth deciding at that point: whether `latest` should follow a version tag rather
than every release, and whether releases should also create a git tag and GitHub
Release for changelog purposes.

[Semantic Versioning](https://semver.org/) fits the project
as: **MAJOR** for incompatible changes to the probe ⇄ web API, the SQLite schema,
or container/compose contracts; **MINOR** for backwards-compatible features;
**PATCH** for backwards-compatible fixes. Pre-1.0, MINOR is the "may break things"
lever.
