# zpool status -LP -t fixtures

**Provenance: reconstructed.** Written from OpenZFS source and man pages, not
captured. See `../README.md` — `#276` stays open until real output replaces them.

`-LP` resolves vdev symlinks to device nodes (`/dev/sda1`) instead of the
partition UUIDs TrueNAS names them by; `-t` adds per-vdev trim state.

| File | What it pins |
|---|---|
| `healthy-mirror.txt` | The baseline: a `config:` block whose only leaf rows are absolute paths, a finished scrub on the `scan:` line that must **not** register as in-progress |
| `degraded-faulted.txt` | A FAULTED member with non-zero counters and a trailing note, plus the multi-line `status:` and `action:` paragraphs whose continuation lines `parseSection` joins |
| `resilvering.txt` | `scan: resilver in progress`, and `(resilvering)` on the replacing vdev — the shape `parseScanState` must read as one operation |
| `spare-in-use.txt` | `AVAIL` and `INUSE` spare rows, which sit in the config block looking like members |
| `raidz2-abbreviated.txt` | A wider topology, and `1.2K` in a counter column — the abbreviation `parseCount` expands |

What none of these can settle is whether OpenZFS really prints
`rebuild in progress`, `(initializing)` or `expansion in progress` — those
wordings are read from source and have never been seen on this pool.
