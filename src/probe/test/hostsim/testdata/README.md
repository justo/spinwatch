# Host output fixtures

Each fixture is one host tool's output, replayed by `hostsim` and read directly by
the parser tests, so a parser is exercised against a file a person can diff rather
than a string literal in the test that asserts on it.

**Every directory states its provenance, and only two values are allowed:**

| | Means | Weight |
|---|---|---|
| **captured** | Taken verbatim from a real system, identifiers replaced when the fixture was derived | Evidence. CI holds the line from here on |
| **reconstructed** | Written from the tool's documentation or source by whoever wrote the parser | **Not evidence.** It proves the parser agrees with its author, which is what #270 already caught once |

A reconstructed fixture still earns its place: it moves the fiction out of a Go
string literal and into one file, so replacing it with a capture is a one-step
change and the diff shows exactly what we believed. But it carries an
`UNVALIDATED(#N)` marker in the code it exercises until a capture replaces it.

Sanitisation happens **here**, when a fixture is derived — never to the raw
sample. Column widths and field lengths are what these parsers key on, so a
regex run over raw output could destroy the thing under test. Pool names,
datasets, hostnames, serials, models and absolute paths are replaced by hand
with the repo's throwaways (`tank`, `pool2`, `ACME HDD4000A`, `SERIAL123`).
