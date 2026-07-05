# Releasing SpinWatch

SpinWatch follows [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.

- **MAJOR** — incompatible changes to the probe ⇄ web API, the SQLite schema, or
  container/compose contracts.
- **MINOR** — backwards-compatible features.
- **PATCH** — backwards-compatible bug fixes.

Pre-1.0, treat MINOR as the "may break things" lever.

## Where the version lives

- Git tags are the source of truth: `vMAJOR.MINOR.PATCH` (e.g. `v0.2.0`).
- The web service reports its version from `SPINWATCH_VERSION`
  (`ts/web/src/routes/api/system.ts`), wired through the image build args in
  `infra/docker-compose.build.yml`. It defaults to `0.0.1` when unset.
- Container images are tagged from the release tag by
  `.github/workflows/images.yml`.

## Cutting a release

1. **Land the work** on `main` and make sure CI is green.
2. **Update the changelog** — move the items under `## [Unreleased]` in
   [`CHANGELOG.md`](../CHANGELOG.md) into a new `## [X.Y.Z] - YYYY-MM-DD`
   section, and add a fresh empty `Unreleased`. Update the link references at
   the bottom.
3. **Tag and push:**
   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
4. **Publish a GitHub Release** for the tag. Publishing the release triggers the
   `Images` workflow, which builds and pushes the `probe` and `web` images to
   GHCR:
   - `ghcr.io/justo/spinwatch/probe`
   - `ghcr.io/justo/spinwatch/web`

   Each gets semver tags (`X.Y.Z`, `X.Y`, `X`) plus `latest`.

## Verifying

- Confirm the `Images` run succeeded and the expected tags exist under the
  GHCR packages.
- The web UI's reported version (from `/api/system`) should match the release
  once images are redeployed with the new `SPINWATCH_VERSION` build arg.
