# Changelog

What changed for someone running SpinWatch, one section per versioned release,
newest first. A section is written in a pull request before the release runs —
the Release workflow refuses a version that has no section here, and copies the
section into the GitHub Release. How: [docs/RELEASING.md](docs/RELEASING.md#release-notes).

## 0.0.1 — 2026-11-26

The first versioned release. SpinWatch records when each hard drive in a TrueNAS
SCALE box spins down and wakes, and names what woke it.

### Features

- A timeline per pool and drive: active, idle, standby and EPC states, each wake,
  the processes doing I/O, scrubs and scheduled tasks on one axis.
- A cause for every wake: the process, file and app or container behind it, or the
  scrub, snapshot, SMART test, host daemon or TrueNAS task when no file was touched.
- A page per drive estimating its power use and the energy standby saved.
- Sleep inspection per pool, before-and-after comparison of a settings change, and
  alerts for drives that never sleep or have stopped sleeping.
- The TrueNAS 25.10 spin-down fix, as steps or applied for you, and putting a drive
  or pool into standby from the UI.
- Supports TrueNAS SCALE 25.04 and 25.10, with 27 ahead of its release.

### Drive database

- 1,225 HDD models with researched data across 115 families, 141 of them complete.
