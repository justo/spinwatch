# blkid -o export fixtures

**Provenance: reconstructed.** Written from the blkid(8) man page, not captured.
See `../README.md` — `#277` stays open until real output replaces this.

| File | What it pins |
|---|---|
| `export.txt` | Blank-line-separated stanzas; ZFS members carrying `TYPE=zfs_member` with `LABEL=<pool>` on the **partition**, which `parseBlkidOutput` strips to the parent disk. Also the noise a real run returns: the boot pool, EFI and swap partitions, and an `ext4` device that must not be read as a member |

The load-bearing question `#277` exists for is whether TrueNAS really presents
it this way. `parseBlkidOutput` returns an empty map on a miss and
`DiscoverPools` reports that as a successful "no ZFS members found", so being
wrong here costs pool membership on every drive with no error anywhere.
