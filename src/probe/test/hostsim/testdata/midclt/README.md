# TrueNAS middleware responses

Captured from the VM rig (#271), TrueNAS SCALE 25.10.7, via `midclt call`.

The rig runs a real `middlewared`, so these envelopes are real even though the
values describe sparse files. Shapes only: a key name, an ejson wrapper or an
absent field is what these pin, never a value.

| File | Call | What it pins |
|---|---|---|
| `auth-me.json` | `auth.me` | `privilege.roles` really is ejson-wrapped as `{"$set": [...]}` — the one part of this shape already known to have been wrong |
| `systemdataset-config.json` | `systemdataset.config` | the four field names, and `pool_set` true when a pool was chosen |
| `docker-config-{25.10,27}.json` | `docker.config` | `pool` and `dataset` (`<pool>/ix-apps`) on 25.10.7 and 27.0.0-RC.1; 27 renamed the registry-mirror fields beside them (#345). Three catalog apps installed (Syncthing, it-tools, Uptime Kuma) |
| `docker-config-unset-{25.10,27}.json` | the same, after `docker.update {"pool": null}` | an Apps service with no pool nulls **both** `pool` and `dataset` — the confirmed clear, not a missing answer (#345) |
| `pool-scrub-query.json` | `pool.scrub.query` | `pool_name` beside the numeric `pool`; `schedule` is a plain cron object (`dow` "7" = Sunday) (#236) |
| `pool-snapshottask-query.json` | `pool.snapshottask.query` | `dataset`, and `begin`/`end` on the schedule (#236) |
| `replication-query.json` | `replication.query` | an automatic replication carries `schedule: null` and fires with `periodic_snapshot_tasks[].schedule` (#236) |
| `cronjob-query.json` | `cronjob.query` | the literal `command` and the cron `schedule` (#236) |
| `core-get-jobs.json` | `core.get_jobs [["method","in",[...]]]` | a scheduled scrub is a `pool.scrub.scrub` job with `credentials: null` (cron's `pool.scrub.run` is not a job); a cron job's scheduled run is `cronjob.run [id, true]`, also `null`; a REST login's run carries `LOGIN_PASSWORD` and the username; a shell `midclt` job reads `null` here once its session closed, though the live event named `UNIX_SOCKET` root (#237) |
| `disk-query-pools.json` | `disk.query [] {"extra": {"pools": true}}` | `devname` is a bare kernel name; `pool` is set only with the extra; non-members (free disks, a phantom `fd0`) are in the result; the boot pool member carries a pool and no `zfs_guid` |
| `disk-query-hddstandby.json` | the same call, after `disk.update <sdi> {"hddstandby": "30"}` | a set HDD Standby is the **string** `"30"`, never a number — a number would fail the whole decode and with it discovery; the default is `"ALWAYS ON"` (#291) |

| `app-query.json` | `app.query [] {"select": ["name", "active_workloads"]}` | container id → app via `active_workloads.container_details[]`, with the full 64-char `id`, `service_name` and `image`; the `select` is honoured at the top level and `active_workloads` comes back whole (#232). One catalog app (Syncthing, `stable`). `active_workloads.networks` was dropped when deriving: it carries the Docker bridge's subnets and nothing reads it |

`auth.me` here is the root session `midclt` uses, not the probe's
`READONLY_ADMIN` key: the envelope is the same, the role list is not.
