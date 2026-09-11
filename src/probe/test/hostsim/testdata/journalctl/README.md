# journalctl --output json fixtures

**Provenance: reconstructed.** Field names are from systemd.journal-fields(7);
the records themselves are invented. See `../README.md` — `#278` stays open
until a real window replaces this.

One JSON object per line, as `--output json --no-pager` emits.

| File | What it pins |
|---|---|
| `wake-window.jsonl` | A window spanning a drive wake: `smartd`, `middlewared` and `zed` records the daemon filter must select, plus `sshd` and `chronyd` records it must drop, plus one record from the probe's own PID which is excluded by PID so our reads are never blamed |
| `binary-message.jsonl` | `MESSAGE` as an array of byte values, which journald uses when the original was not valid UTF-8, and a record with no `_COMM` where `SYSLOG_IDENTIFIER` is the only name |

`#278`'s real question is not the encoding — it is whether `daemonRe` names the
daemons that actually wake a parked drive on TrueNAS. A filter that is too
narrow returns an empty list, which is indistinguishable from a quiet window.
