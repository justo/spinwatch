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
