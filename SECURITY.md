# Security

SpinWatch runs a container with real privilege on a NAS. Reports of security
problems are welcome and are taken seriously.

## Reporting a vulnerability

**Please do not open a public issue.** Use GitHub's private reporting instead:
on this repository, open **Security → Report a vulnerability**. That creates an
advisory only the maintainer can see.

A useful report says:

- the SpinWatch version or image tag, and the TrueNAS release
- what an attacker needs to start with (network access, a signed-in session, a
  file the operator imports, another app on the NAS)
- what they end up able to do
- the steps, or a proof of concept

Please replace pool names, hostnames, serial numbers and paths with
placeholders. The report does not need them.

This is a small project with one maintainer. You will get a reply, and a fix or
a decision, but not on a guaranteed clock.

## Supported versions

Only the most recent release is fixed. Images are published as `latest` and by
version; see [`docs/RELEASING.md`](docs/RELEASING.md).

## What counts

**In scope**

- Reaching the app, the probe or either TrueNAS API key without the admin's
  credentials.
- Going from a SpinWatch admin session to more than the app is meant to allow:
  reading a stored TrueNAS key, running anything on the NAS other than the
  managed remedy the operator previewed.
- A page on another origin making a signed-in browser change something.
- A database file that does more than restore history when it is imported.
- Anything that lets the unprivileged `core` container act with the `probe`
  container's privilege beyond the probe's documented API.

**By design, and not a vulnerability on its own**

- The `probe` container has host-level access. It needs fanotify, raw ATA
  commands and the host's own tools, and the README's Security section lists
  exactly what it is given.
- Whoever can read the app's data volume, or set its environment variables, can
  read the stored TrueNAS keys and reset the admin account.
- Whoever reaches a fresh install first claims it. Setup is unauthenticated
  until an admin account exists; see [`docs/AUTH.md`](docs/AUTH.md).
- The app is served over plain HTTP unless you put it behind a TLS proxy.

## For operators

- Do not expose SpinWatch to the internet. It is built for a trusted LAN.
- If you serve it over HTTPS, set `AUTH_COOKIE_SECURE=true`.
- Give SpinWatch a `READONLY_ADMIN` key, never a full-admin one.
- A `SYSTEM_CRON_WRITE` key is root on the NAS. Store one only if you use a
  managed remedy, and when you remove it from SpinWatch, **revoke it in TrueNAS
  too**.
- Only import a database backup you made yourself.

The standing review of the app's security, with its threat model and open
findings, is [`docs/2026-11-11-security-review.md`](docs/2026-11-11-security-review.md).
