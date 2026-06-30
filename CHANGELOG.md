# Changelog

All notable changes to SpinWatch are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

See [`docs/RELEASING.md`](docs/RELEASING.md) for how releases are cut.

## [Unreleased]

### Added
- `LICENSE` (GPL-2.0-or-later) and `NOTICE` with smartmontools `drivedb.h`
  attribution.
- Dependency vulnerability scanning in CI (`govulncheck` for the probe,
  `bun pm audit` for the TypeScript workspace) and a Dependabot config.
- Scheduled workflow that syncs new entries from upstream smartmontools
  `drivedb.h` and opens a PR on changes.
- This changelog and a release/versioning guide.

[Unreleased]: https://github.com/justo/spinwatch/commits/main
