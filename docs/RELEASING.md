# Publishing SpinWatch

Every merge to `main` builds and publishes container images to GHCR. There is no
separate release step today — `main` is what ships.

## Images

[`.github/workflows/images.yml`](../.github/workflows/images.yml) publishes two
public packages:

- `ghcr.io/justo/spinwatch/probe`
- `ghcr.io/justo/spinwatch/web`

Each merge to `main` produces two tags per image:

| Tag | Moves? | Use |
| --- | --- | --- |
| `latest` | Yes — on every merge to `main` | What the NAS tracks by default |
| `sha-<short>` | No — one per commit | Pinning and rollback |

Manual `workflow_dispatch` runs build **without** pushing, so you can validate a
Dockerfile change without moving `latest`.

Concurrent merges are handled by a `concurrency` group keyed on the ref: a newer
commit cancels an in-flight build of the same branch, so `latest` always ends up
pointing at the newest commit rather than whichever build happened to finish last.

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

- Confirm the `Images` run succeeded and both tags exist under the GHCR packages.
- `/api/system` should report the commit SHA matching the image you deployed.

## Adding a versioned release flow later

The workflow already carries `type=semver` tag rules. They emit nothing without a
git tag, so they are inert today — pushing a `vX.Y.Z` tag and publishing a GitHub
Release will produce `X.Y.Z`, `X.Y`, and `X` tags with no workflow changes.

Two things would need deciding at that point:

- Whether `latest` should follow releases instead of `main`. Today it is wired to
  the default branch only (`enable={{is_default_branch}}`), so a release does
  **not** move it.
- What `SPINWATCH_VERSION` should be on release builds — the expression already
  prefers `github.event.release.tag_name` when present.

If you do adopt this, [Semantic Versioning](https://semver.org/) fits the project
as: **MAJOR** for incompatible changes to the probe ⇄ web API, the SQLite schema,
or container/compose contracts; **MINOR** for backwards-compatible features;
**PATCH** for backwards-compatible fixes. Pre-1.0, MINOR is the "may break things"
lever.
