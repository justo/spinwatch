# openSeaChest EPC fixtures

Captured from a live TrueNAS box (#270), openSeaChest_PowerControl 3.4.0.

**Table shapes, spacing and wording are verbatim.** Model numbers, serials and
firmware revisions are fictional — sanitisation happens here, when a fixture is
derived, never to the raw sample (see "Unproven assumptions" in the root `AGENTS.md` for why).

| File | What it pins |
|---|---|
| `all-states.txt` | Every state reported, every Current Timer disabled while the defaults are enabled — proves `0` unstarred is "off", not "unset" |
| `no-idle-a.txt` | Idle A absent entirely; Standby Z enabled at 18000 units |
| `no-standby-y.txt` | Standby Y absent; Idle C disabled while its default is non-zero |
| `unsupported.txt` | A SATA SSD. Exit 4 and one prose line — a real answer, not a parse failure |
