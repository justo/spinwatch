# Security

Please don't open a public issue for a security problem. Use **Security →
Report a vulnerability** on this repo instead. Leave out real pool names,
hostnames, serials and paths.

Only the latest release gets fixes.

## Not a vulnerability on its own

- The `probe` container has host-level access. It needs it; the README's
  Security section lists what it gets.
- Anyone who can read the data volume or set the env vars can read the stored
  TrueNAS keys and reset the admin account.
- Whoever reaches a fresh install first claims it (see [`docs/AUTH.md`](docs/AUTH.md)).
- Plain HTTP unless you put a TLS proxy in front.

## Running it safely

- Keep it on your LAN, not the internet.
- Behind HTTPS, set `AUTH_COOKIE_SECURE=true`.
- Use a `READONLY_ADMIN` key, never full admin.
- A `SYSTEM_CRON_WRITE` key is root on the NAS. Only store one if you use a
  managed remedy, and revoke it in TrueNAS when you remove it here.
- Only import database backups you made.

Threat model and findings: [`docs/2026-11-11-security-review.md`](docs/2026-11-11-security-review.md).
