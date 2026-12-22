# Contributing

For anything beyond a small fix, open an issue or discussion first.

1. Branch from `develop` and open your PR against it. [Set up](README.md#development)
2. Before committing, run `task fmt`, `task lint` and `task test`. For probe changes, also run
   `gofmt -w src/probe/`.
3. Fill in the PR template. A maintainer adds the labels.

Two rules are strict:

- **No private information.** Keep real pool, dataset and share names, hostnames, serial numbers,
  addresses and keys out of code, tests, screenshots and PR text.
- **Test fixtures are real captures.** Files under `testdata/` must be sanitized output from a real
  system, never written from documentation.

[`AGENTS.md`](AGENTS.md) has the details.
