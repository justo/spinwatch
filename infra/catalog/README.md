# TrueNAS catalog assets

**Nothing here is wired up, and there is no date for when it will be.** No
build, CI job, compose file or Taskfile target reads this directory; SpinWatch
is not submitted to the TrueNAS catalog and is not queued for submission. These
are notes-in-schema-form, kept here so the findings behind them survive.

`questions.yaml` is the platform-credential slice of SpinWatch's catalog app
definition, written for #242. It is not a complete app: the submission —
`app.yaml`, the `templates/` tree, icon, and the remaining question groups
(ports, storage, resources) — is #44, which sits behind #148 (establish the
minimum privilege set) and #147 (drop the bundled host tools) so the definition
asks for the minimum rather than today's maximum. Treat the shape below as a
draft that a real submission will revisit, not as settled.

Three things here are load-bearing and easy to lose in a rewrite:

- **`host.docker.internal` via the host gateway.** Catalog apps cannot mount
  middlewared's Unix socket: `/var/run/middleware` is on the restricted-path
  blocklist in `truenas/apps`, enforced on every `host_path` mount with symlink
  resolution. The network API is the only path, and `add_extra_host` is the
  first-class library call that reaches it.
- **The key is optional at install time.** SpinWatch requires a credential, but
  collecting it here would mean typing it on the install form before any admin
  account exists. #243 collects it from an authenticated operator instead;
  these questions exist so a scripted deploy can seed one.

- **One storage entry per pool, chosen by the user.** `host_path` refuses bare
  `/mnt` (#249). Each `/mnt/<pool>` must be mounted at the same path inside the
  container, since watch paths are the host's mountpoints. A pool left out, or a
  dataset created since the last start, is listed on SpinWatch's System page.

`community/omni-infra-provider-truenas` is the precedent for the whole pattern.

**The install notes must say what removal leaves behind** (#485). The spin-down
fix lives in TrueNAS as root cron and Init/Shutdown entries, so deleting the app
leaves them running. Whether a catalog app can run anything on removal has not
been checked. Reuse the "Before you remove SpinWatch" section of the root
`README.md` in `app.yaml`'s notes.
