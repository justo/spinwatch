# Changelog

All notable changes to SpinWatch are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

See [`docs/RELEASING.md`](docs/RELEASING.md) for how releases are cut.

## [Unreleased]

### Changed

- Browser sessions now last 30 days instead of 7, are slid forward on every
  authenticated request once past their halfway mark, and survive restarts and
  redeploys without configuring `AUTH_SECRET` — the cookie-signing secret is
  generated once and persisted in the database. New `AUTH_SESSION_TTL_DAYS`
  env var tunes the lifetime.
