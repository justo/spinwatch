# `/proc/spl/kstat/zfs/<pool>/txgs`

Captured from the VM rig (#271), zfs-2.3.9-1, `head -12` of pool1's ring.

Pins the self-describing header the parser indexes by name, and the `C`
(committed) state. `headerIndex` returning nil skips every row, so a header we
misread looks exactly like a pool with no writes.

The header is identical on 25.04.2.6 (zfs-2.3.0-1), checked 2026-11-23 (#486).

`pool2-snapshot.txt` is the header and the newest six rows of an idle `pool2`'s
ring, 12s after `zfs snapshot pool2@…` on 25.10.7 (zfs-2.3.9-1), 2026-11-27
(#542). The snapshot commits two txgs (175, 176) that write ~650 KiB each with
`ndirty` 0; the idle txgs around them write nothing.
