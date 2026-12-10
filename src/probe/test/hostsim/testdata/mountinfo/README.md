# `/proc/1/mountinfo`

Captured from the VM rigs on 2026-10-22 (#234), 2026-11-17 (#486) and 2026-12-10 (#488), as root on the
guest, with Docker apps enabled so `/mnt/.ix-apps` and its children are present:

| File | Release | OpenZFS |
|---|---|---|
| `25.04.2.6.txt` | TrueNAS 25.04.2.6, 2026-11-17 (#486) | 2.3.0 |
| `25.10.7.txt` | TrueNAS 25.10.7 | 2.3.9 |
| `27.0.0.txt` | TrueNAS 27.0.0, 2026-12-10 (#488) | 2.4.4 |
| `25.10.7-stacked.txt` | TrueNAS 25.10.7, a second rig from the same image | 2.3.9 |
| `27.0.0-lxc.txt` | TrueNAS 27.0.0 with a running libvirt-LXC container on `pool2`, 2026-12-10 (#488) | 2.4.4 |
| `25.10.7-container.txt` | TrueNAS 25.10.7: `/proc/self/mountinfo` **inside a container**, 2026-11-08 (#454) | 2.3.9 |

`25.10.7-container.txt` is `docker run --rm -v /mnt/pool1:/x -v /mnt/pool1/sw454dir:/y:ro <image> cat /proc/self/mountinfo`
on the same guest as `25.10.7.txt`. It pins what fanotify path translation reads:
a whole-dataset bind (`/ /x`), a subdirectory bind (`/sw454dir /y`), the child
dataset `pool1/foobar` carried under the first bind, and Docker's own
`/etc/resolv.conf` file binds out of `pool1/ix-apps/docker`. Mount ids are the
container's, and they match nothing in the host capture.

`27.0.0-lxc.txt` pins 27's container layout: `<pool>/.truenas_containers` at
`/mnt/.truenas_containers/<pool>`, with `containers/<name>` and `images/<image>`
children (image names carry colons). While the container runs, its dataset is
mounted a second time, idmapped, at `/run/truenas_containers/root/<uuid>`, and
that is the path `zfs mount -j` lists for it.

The `27.0.0` files replace the 27.0.0-RC.1 captures (#234, #374). Both layouts match
the RC. The one change is the TrueSearch system dataset, `.system/truesearch` on the RC
and `.system/truesearchd` on 27.0.0.

Each `<release>-zfs-mount-j.json` beside it is `zfs mount -j` from the same guest a
moment later, with nothing mounted in between. Dataset discovery used to parse
that; it now reads the ZFS lines of PID 1's table, which is what `zfs mount`
lists. `TestDatasetsFromMounts_MatchZfsMountCaptured` holds the table to
reproducing every entry the command gave.

Two things the captures show that the command hides:

- `pool1/.system/cores` is mounted twice, at `/var/db/system/cores` and
  `/var/lib/systemd/coredump`. `zfs mount -j` is keyed by dataset and lists one.
- `/proc/sys/fs/binfmt_misc` is a real stack: systemd's autofs trigger with
  binfmt_misc mounted on top at the same path.

`25.10.7-stacked.txt` was made for #234 and destroyed straight after the capture:
`pool1/sw234a` and `pool1/sw234b` share the mountpoint `/mnt/pool1/sw234stack`,
`pool1/sw 234 space` has spaces in its name, and `pool1/foobar@sw234` is mounted
by listing its `.zfs/snapshot` directory. `/mnt/mnt/...` is real: TrueNAS
imports pools with altroot `/mnt`, so a `mountpoint=/mnt/...` gains a second one.
`zfs mount -j` lists both stacked datasets at the one path; the mount table says
which of them is on top.
