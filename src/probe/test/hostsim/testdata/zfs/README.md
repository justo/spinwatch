# `zfs get` atime/relatime

Captured from the VM rigs on 2026-10-25 (#77), as root on the guest, with the exact
argv `hostcmd.zfsGetAtimeCmd` builds (minus the `nsenter` prefix):

    zfs get -H -p -r -t filesystem -o name,property,value,source atime,relatime pool1 pool2

Decoded from base64 so the tabs are byte-exact. Nothing was sanitised: the pools,
datasets and the system dataset's suffix are the rig's own.

| File | Release | OpenZFS |
|---|---|---|
| `get-atime-25.10.7.txt` | TrueNAS 25.10.7 | 2.3.9 |
| `get-atime-27.0.0-RC.1.txt` | TrueNAS 27.0.0-RC.1 | 2.4.4 |

The `pool1/sw77*` datasets were made for the capture (via `pool.dataset.create`, plus
`zfs set relatime=…` and a `zfs create` for the name with a space) and destroyed
straight after. The same datasets on 25.04.2.6 (OpenZFS 2.3.0, 2026-11-22, #486) gave
the same output shape, so that capture was not kept:

| Dataset | atime | relatime |
|---|---|---|
| `sw77on` | on, local | on, default |
| `sw77on/child` | on, `inherited from pool1/sw77on` | on, default |
| `sw77off` | off, local | on, default |
| `sw77inh` | off, `inherited from pool1` | on, default |
| `sw77strict` | on, local | off, local |
| `sw77rel` | on, local | on, local |
| `sw77 space` | on, local | on, default |

What these pin:

- Four tab-separated fields; the name may contain spaces, never tabs.
- An inherited source names its dataset: `inherited from <dataset>`.
- TrueNAS creates every pool root with `atime=off` **local**, so a default install
  has no dataset reading `atime on default`; `on` is somebody's setting.
- 27 adds `pool1/.system/truenas_zfstierd` (atime off, local), `truesearch` and
  `webshare`. The shape is otherwise identical across the two releases.

Running the command read nothing from any pool member: `/proc/diskstats` before
and after (with the page cache dropped first) showed zero completed reads on every
data disk on both guests. That is the rig, on sparse files: on real drives the same
command has read the disks and woken a parked pool (#284).
