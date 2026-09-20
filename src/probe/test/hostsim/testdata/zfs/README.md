# `zfs mount -j`

Captured from the VM rig (#271), zfs-2.3.9-1, with Docker apps enabled so
`/mnt/.ix-apps` and its children are present.

JSON, so a key we have wrong does not fail to parse — it decodes to the zero
value and the probe runs with no watch paths and no error. This fixture is the
only thing standing between that and a silent outage.

Also settles #281's canonical mountpoints: `/var/db/system` (`pool1/.system`),
`/mnt/.ix-apps` (`pool1/ix-apps`), and the Docker data-root one level in at
`/mnt/.ix-apps/docker` — each a dataset of its own, mounting under its parent.
