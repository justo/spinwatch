# `/proc/spl/kstat/zfs/<pool>/txgs`

Captured from the VM rig (#271), zfs-2.3.9-1, `head -12` of pool1's ring.

Pins the self-describing header the parser indexes by name, and the `C`
(committed) state. `headerIndex` returning nil skips every row, so a header we
misread looks exactly like a pool with no writes.

The header is identical on 25.04.2.6 (zfs-2.3.0-1), checked 2026-11-23 (#486).
