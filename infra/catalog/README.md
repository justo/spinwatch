# TrueNAS catalog assets

`questions.yaml` is the platform-credential slice of SpinWatch's catalog app
definition, written for #242. It is not yet a complete app: the submission —
`app.yaml`, the `templates/` tree, icon, and the remaining question groups
(ports, storage, resources) — is #44.

Two things here are load-bearing and easy to lose in a rewrite:

- **`host.docker.internal` via the host gateway.** Catalog apps cannot mount
  middlewared's Unix socket: `/var/run/middleware` is on the restricted-path
  blocklist in `truenas/apps`, enforced on every `host_path` mount with symlink
  resolution. The network API is the only path, and `add_extra_host` is the
  first-class library call that reaches it.
- **The key is optional at install time.** SpinWatch requires a credential, but
  collecting it here would mean typing it on the install form before any admin
  account exists. #243 collects it from an authenticated operator instead;
  these questions exist so a scripted deploy can seed one.

`community/omni-infra-provider-truenas` is the precedent for the whole pattern.
