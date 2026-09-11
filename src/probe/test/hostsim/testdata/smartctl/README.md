# smartctl --json --info fixtures

**Provenance: reconstructed.** Written from smartmontools documentation, not
captured. See `../README.md` — these are not evidence, and `#275` stays open
until a real dump replaces them.

The argv is fixed: `smartctl --json --nocheck=standby --device=sat --info <dev>`.

| File | Exit | What it pins |
|---|---|---|
| `spinning.json` | 0 | `power_mode.name` present on a drive that is turning — the case `State` trusts whatever the exit code says |
| `standby.json` | 2 | Bit 1 set, valid JSON, no error-severity message. `power_mode.name` is still reported, so the early-exit branch below it is a fallback, not the normal path |
| `standby-no-power-mode.json` | 2 | The pre-7.5 shape: no `power_mode` at all, so only the exit bit says STANDBY |
| `open-failed.json` | 2 | Same exit bit as standby, distinguished **only** by `severity: "error"`. Reading this as STANDBY renders a dead drive as the best-behaved one on the dashboard |

The open question `#275` exists for is the `power_mode.name` vocabulary:
`drives.spinningStates` is an allowlist, and nothing here proves it is the right
one for these drives.
