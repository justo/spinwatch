# TrueNAS catalog app

`spinwatch/` is SpinWatch's app definition for `truenas/apps` (#44). It is not submitted yet.

It needs a release with eBPF capture (#656), since the probe mounts no `/mnt`. Before submitting, set
that release in `app.yaml` (`app_version`) and `ix_values.yaml` (both image tags).

## Test

In a clone of [`truenas/apps`](https://github.com/truenas/apps), with Docker running:

```bash
cp -r <spinwatch>/infra/catalog/spinwatch ix-dev/community/
./.github/scripts/ci.py --app spinwatch --train community --test-file basic-values.yaml --render-only=true
./.github/scripts/ci.py --app spinwatch --train community --test-file https-values.yaml --render-only=true
```

The script also updates `app.yaml`. The probe needs a TrueNAS host, so test a real install there.

## Constraints

- Catalog apps can't mount `/var/run/middleware`, so the probe uses the API through `host.docker.internal`.
- The library drops every capability. Without `SYS_CHROOT` the probe can't enter the host mount namespace.
- TrueNAS redeploys the app when its certificate renews, which delivers the new pair.
