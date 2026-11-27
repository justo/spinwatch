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

## ZFS event daemon

`zed.json` contains two records from the 25.10.7 rig on 2026-11-27. The ZED
handler logged a pool import through `logger` with the `zed` syslog tag, and
the daemon logged its own startup. Only the fields the probe reads are kept.
The records confirm how to identify ZED notifications. Wake attribution still
needs a capture spanning a physical drive wake.

`zed-27.json` holds three ZED handler records from the 27.0.0-RC.1 rig on
2026-11-27, copied field for field. On 27 most of them arrive without
`_SYSTEMD_UNIT`, and one without `_COMM`, as the short-lived `logger` exits
before journald reads its cgroup.

## `@<epoch>` bounds (#278)

Run on both rigs on 2026-11-07, 25.10.7 (systemd 254) and 27.0.0-RC.1 (systemd 257),
each guest on `America/Los_Angeles`: `journalctl --since @<t-120> --until @<t>
--output json --no-pager` exited 0 and returned the same records, by `__CURSOR`,
as the same window given as zoneless local time. The window itself is not kept: it
is the capture session's own records. `at-epoch-invalid.txt` is what both printed,
verbatim, for `--since @notanumber`, with the exit code appended.

## 25.04.2.6 (#486)

Re-run 2026-11-23 on the 25.04 rig (systemd 252, sudo 1.9.13p3) with the same cron job,
left to fire on its own. Same shape: cron logs `midclt call cronjob.run <id> true`, and the
test appears only as middlewared's `sudo` `@cee:` record. Parsed by `journal.parse` and fed
to core's `buildJournalAttributions`, it came out primary as `SMART test`,
`disk.smart_test SHORT`. Not kept as a fixture, since nothing differs from the 25.10 one.
