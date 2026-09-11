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
