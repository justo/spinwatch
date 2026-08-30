# Platform probe — one-shot fact collection from a live TrueNAS

Gathers the platform facts the **#224** epic is built on, and redacts them so the
result is safe to paste into an issue or hand to a session.

Everything is **read-only**. No setting is changed and no drive is woken: every
call hits middleware's own cached tables or reads a file. Nothing here uses
`smartctl` against a device or touches `/dev`.

## Run it

On the TrueNAS shell, as root:

```bash
sudo bash collect.sh
```

To also test the network + API-key path (#242), create the key first — see
`docs/AUTH.md` → *First run* for the group/privilege/user steps — then:

```bash
sudo bash collect.sh --api-key '<id>-<key>'
```

The key is used for one authentication call and is **never written to either
output file**; only `{authenticated: true|false}` and the disk count are kept.

## What comes out

| File | |
|---|---|
| `<name>.redacted.json` | Placeholders substituted. **Review, then share.** |
| `<name>.raw.json` | Real identifiers **and the redaction map**. `chmod 600`. Never leaves the NAS. |

The map lives only in the raw file, so you can cross-reference locally without
the mapping itself ever being shared.

Redaction substitutes stable placeholders — pool names → `pool1`, `pool2`;
serials → `SERIAL1`; app names → `app1`; hostname → `mynas`; IPs → `0.0.0.0`;
`lunid`/`zfs_guid` blanked. Relationships survive (`pool1` is always the same
pool) while the names do not.

## Read the redacted file before sharing it

The map is built from fields with predictable names. **Dataset names, SMB share
names and cron command strings are not auto-redacted** — they are too free-form
to match reliably, and a cron command in particular can contain absolute paths.

```bash
grep -Ei 'serial|lunid|/mnt/|@|[0-9]{1,3}(\.[0-9]{1,3}){3}' <name>.redacted.json
```

Per `CLAUDE.md` → *No private information*: if you are unsure whether a string is
safe, ask before sharing it. Do not partially redact.

## What each section answers

| Section | Question | Issue |
|---|---|---|
| `system_dataset` | Is the system dataset on a pool we monitor? If so that pool can never sleep | #225 |
| `disks` | Do `hddstandby` / `advpowermgmt` / `pool` / `enclosure` look as expected? | #226 #231 |
| `epc` | What does `--showEPCSettings` actually print, and does the drive's real timer match `hddstandby`? | #238 #226 |
| `scrub_tasks` `cron_jobs` `snapshot_tasks` | Is there a `midclt call disk.smart_test` cron entry? Do schedules carry the fields the wake calendar needs? | #236 #228 |
| `apps` | Does `app.query` give container id → name/image/volumes? | #232 |
| `audit_config` | Is SMB auditing on for any share? | #183 |
| `host` | Is `drivetemp` loaded, is netdata running, is `openSeaChest`/`smbstatus` present, does `zpool events` have a backlog? | #229 #238 #239 #227 |
| `api_key_test` | Does a `READONLY_ADMIN` key authenticate over the network path? | #242 |

## Re-run it after a TrueNAS upgrade

#233 makes per-release re-verification a standing task. Re-running this and
diffing the redacted output against the last one is the cheapest way to see
whether a release moved anything we depend on.
