# TrueNAS middleware responses

Captured from the VM rig (#271), TrueNAS SCALE 25.10.7, via `midclt call`.

The rig runs a real `middlewared`, so these envelopes are real even though the
values describe sparse files. Shapes only: a key name, an ejson wrapper or an
absent field is what these pin, never a value.

| File | Call | What it pins |
|---|---|---|
| `auth-me.json` | `auth.me` | `privilege.roles` really is ejson-wrapped as `{"$set": [...]}` — the one part of this shape already known to have been wrong |
| `systemdataset-config.json` | `systemdataset.config` | the four field names, and `pool_set` true when a pool was chosen |
| `disk-query-pools.json` | `disk.query [] {"extra": {"pools": true}}` | `devname` is a bare kernel name; `pool` is set only with the extra; non-members (free disks, a phantom `fd0`) are in the result; the boot pool member carries a pool and no `zfs_guid` |

`auth.me` here is the root session `midclt` uses, not the probe's
`READONLY_ADMIN` key: the envelope is the same, the role list is not.
