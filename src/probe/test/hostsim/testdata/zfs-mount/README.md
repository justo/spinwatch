# zfs mount -j fixtures

**Provenance: reconstructed.** Written from the zfs(8) man page, not captured.
See `../README.md` — `#277` stays open until real output replaces this.

| File | What it pins |
|---|---|
| `mounts.json` | The `output_version` envelope and the `datasets` map, keyed by dataset name with a `mountpoint` on each. Includes the system dataset at `/var/db/system` and the apps dataset at `/mnt/.ix-apps`, which is what `internal/placement` matches on (#281), plus an unmonitored `boot-pool` entry that must be filtered out |

This is the fixture whose being wrong is hardest to notice: it is **JSON**, so a
renamed key does not fail to unmarshal — it decodes to the zero value, and the
probe runs with no watch paths, no events, and no error.
