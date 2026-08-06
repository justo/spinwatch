# Changelog

All notable changes to SpinWatch are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

See [`docs/RELEASING.md`](docs/RELEASING.md) for how releases are cut.

## [Unreleased]

### Added

- SpinWatch now recognises known causes of drive activity. Processes that report
  an unhelpful name are identified and labelled — TrueNAS' management daemon, for
  instance, presents to the kernel as `asyncio_loop` and is now shown as
  `middlewared (asyncio_loop)` on the timeline. Recognition is re-applied to
  existing history whenever the knowledge base gains new entries, and a dismissible
  dashboard card reports what a new release identified.

### Changed

- Browser sessions now last 30 days instead of 7, and survive restarts and
  redeploys without configuring `AUTH_SECRET` — the cookie-signing secret is
  generated once and persisted in the database. New `AUTH_SESSION_TTL_DAYS`
  env var tunes the lifetime.
