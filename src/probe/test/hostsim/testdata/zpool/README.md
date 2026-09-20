# `zpool status -LP -t` fixtures

Captured from a TrueNAS SCALE 25.10.7 guest on the VM rig (#271), zfs-2.3.9-1,
with the exact argv `hostcmd.zpoolStatusCmd` uses. Verbatim, tabs included — the
rig's pool names, serials and partitions are invented by construction, so
nothing here was sanitised.

What the rig cannot produce is a *value*: these are sparse files, so the shapes
are real and the devices are not. Degraded, resilvering and spare-INUSE layouts
are still owed — `zpool offline` on the rig can induce them (#276).

| File | What it pins |
|---|---|
| `status-LP-t-pool1.txt` | raidz2 + mirrored log + cache + AVAIL spare. `(untrimmed)` on every leaf including the spare, and `logs` carries a trailing TAB that `cache` and `spares` do not |
| `status-LP-t-pool2.txt` | Two-device mirror, the simplest whole-pool shape |
| `status-LP-t-boot-pool.txt` | A fresh install names its boot pool `boot-pool`, not the CORE-era `freenas-boot` every older fixture carries |
