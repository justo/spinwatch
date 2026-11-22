# Host output fixtures

A fixture here is **output captured from a real system**, with identifiers
replaced by hand when the fixture was derived. That is the only kind there is.

A plausible-looking file written from a tool's documentation is not a weaker
fixture, it is a worse one: it proves the parser agrees with whoever wrote it,
and it does so while looking like evidence. That is exactly how #270 stayed
green for two releases while parsing nothing a drive had ever printed. If no
capture exists, the parser's shape stays a string literal in its own test, where
it is visibly a guess, and the code carries an `UNVALIDATED(#N)` marker.

| Directory | Tool | Captured |
|---|---|---|
| `epc/` | `openSeaChest_PowerControl --showEPCSettings` | 3.4.0, live TrueNAS (#270) |
| `zpool/` | `zpool status -LP -t`, `zpool events -v` | the VM rig (#271) |
| `mountinfo/` | `/proc/1/mountinfo`, with `zfs mount -j` beside it | the VM rig, 25.10.7 and 27.0.0-RC.1 (#234) |
| `txgs/` | `/proc/spl/kstat/zfs/<pool>/txgs` | the VM rig |
| `diskstats/` | `/proc/diskstats` | the VM rig |
| `cgroup/` | `/proc/<pid>/cgroup` | the VM rig |
| `nsenter/` | nsenter's two failure diagnostics | the VM rig |
| `midclt/` | TrueNAS middleware responses | the VM rig; `remedy-*` on the VM rigs, 2026-11-04, 25.10.7 and 27.0.0-RC.1 (#429), and 25.04.2.6, 2026-11-22 (#486) |
| `sysfs/` | `/sys/block/<dev>/device/{vendor,model,vpd_pg89}` | the VM rig, 25.10.7 and 27.0.0-RC.1 (#356) |
| `smartctl/` | `smartctl --json --nocheck=standby --info` (bundled 7.5) | the VM rig, 25.10.7 and 27.0.0-RC.1 (#356) |
| `sgraw/` | `sg_raw` CHECK POWER MODE via ATA PASS-THROUGH(16), decoded sense fields | live TrueNAS 25.10, HGST and Seagate drives (#407) |
| `journalctl/` | `journalctl --output json`, a SMART-test cron run | the VM rig, 2026-10-19 (#228) |
| `smbstatus/` | `smbstatus -j` | the VM rigs, 2026-10-22, 25.10.7 and 27.0.0-RC.1 (#239); 25.04.2.6, 2026-11-22 (#486) |
| `zfs/` | `zfs get -H -p -r -t filesystem -o name,property,value,source atime,relatime` | the VM rigs, 2026-10-25, 25.10.7 and 27.0.0-RC.1 (#77); 25.04.2.6, 2026-11-22 (#486) |

Everything marked "the VM rig" was captured on 2026-09-20 from a TrueNAS SCALE
25.10.7 guest; each directory's own README says exactly what produced it.

A rig capture needs no sanitising — its pools and serials are invented already —
but it can only pin a *shape*. A value (a power state, a real serial, a
temperature) still has to come from the array.

Everything else the probe parses is still owed a capture.
`docs/CAPTURE-REQUESTS.md` is the list, with the exact read-only command for
each and whether running it wakes a drive.

## Deriving a fixture from a sample

Sanitise **here**, when the fixture is written — never by running a scrubber over
the raw sample. Column widths and field lengths are what these parsers key on, so
rewriting `SERIALABCD1234` to `SERIAL123` inside a fixed-width table changes the
thing under test. Read the raw output, decide by hand which string is a serial,
and write the fixture with the repo's throwaways (`tank`, `pool2`, `mynas`,
`ACME HDD4000A`, `SERIAL123`). The raw sample is never committed.
