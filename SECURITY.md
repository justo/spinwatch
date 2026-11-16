# Security

## Reporting a security problem

Please report security problems privately through this repository's
**Security → Report a vulnerability** page. If that option is unavailable,
open an issue asking for a private reporting channel, without including
the security problem's details.

Include the affected version, how to reproduce the problem, and its likely
impact. Remove API keys and personal information from examples and logs.

For ordinary bugs and questions, use GitHub Issues.

## Supported versions

Security fixes are provided in the latest release. Older releases do not
receive backported fixes.

## Running SpinWatch safely

SpinWatch is intended for a trusted home or NAS network. Do not expose it
directly to the internet. For remote access, use a VPN or an authenticated
HTTPS proxy.

- Complete initial account setup before making the app accessible to
  other users.
- To serve HTTPS, give core a certificate (`docs/HTTPS.md`); the cookie is then `Secure`. Behind your own HTTPS proxy, set `AUTH_COOKIE_SECURE=true`.
- Use a dedicated TrueNAS account with a `READONLY_ADMIN` API key for
  monitoring.
- Only configure a `SYSTEM_CRON_WRITE` key if you use managed remedies.
  This key can execute commands as root on the NAS.
- Removing a key from SpinWatch does not revoke it in TrueNAS. Revoke it
  there if you no longer need it or suspect exposure.
- Protect SpinWatch's data volume and backups: they contain sensitive
  activity history and may contain stored credentials.
- Only import database backups you trust.

The probe requires extensive host access to monitor the NAS.
Only install images and updates you trust.
