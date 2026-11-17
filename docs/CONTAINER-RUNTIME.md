# Core container runtime

Compose drops all Linux capabilities from core and enables `no-new-privileges`.
The app retains its existing container user so it can continue reading the
TrueNAS-managed TLS key mounted read-only at `/certs` (see [HTTPS.md](HTTPS.md)).
Moving to UID 568 is deferred until there is a straightforward app-readable
certificate workflow that preserves renewal.

The filesystem remains writable and `/tmp` keeps its normal behavior for
maintenance and database import/export. There is no ownership upgrade, recursive
`chown`, restrictive tmpfs, or forced change to temporary-file/cache locations.
The probe socket permissions and log ownership remain unchanged.
