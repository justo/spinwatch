# `journalctl --output json`

Captured from the VM rig (#228), TrueNAS SCALE 25.10.7, systemd 254, on
2026-10-19: a cron job `midclt call disk.smart_test SHORT '["*"]'` created with
`cronjob.create`, left to fire once, then deleted.

`smart-test-cron.json` is the window's `cron.service` and `middlewared.service`
records, verbatim; the capture session's own sudo lines are dropped. It pins
the 25.04+ SMART-test shape: cron logs only `midclt call cronjob.run <id>`, and
the test itself appears solely as middlewared's `sudo` record of the command
(`_COMM=sudo`, an `@cee:` JSON message). No `midclt` comm is ever logged.

`smart-test-cron.entries.json` is derived: the entries the probe's `journal.parse`
serves for that capture, written by `go test ./internal/journal -update`. Core's
attribution test reads it, so core is tested on what the probe actually sends.

It spans no drive wake (the rig's drives never park), so it settles the record
format and this shape, not whether `daemonRe` covers what wakes a real array.

## `@<epoch>` bounds (#278)

Run on both rigs on 2026-11-07, 25.10.7 (systemd 254) and 27.0.0-RC.1 (systemd 257),
each guest on `America/Los_Angeles`: `journalctl --since @<t-120> --until @<t>
--output json --no-pager` exited 0 and returned the same records, by `__CURSOR`,
as the same window given as zoneless local time. The window itself is not kept: it
is the capture session's own records. `at-epoch-invalid.txt` is what both printed,
verbatim, for `--since @notanumber`, with the exit code appended.
