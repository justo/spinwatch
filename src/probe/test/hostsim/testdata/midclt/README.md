# TrueNAS middleware responses

Captured from the VM rig (#271), TrueNAS SCALE 25.10.7, via `midclt call`.

The rig runs a real `middlewared`, so these envelopes are real even though the
values describe sparse files. Shapes only: a key name, an ejson wrapper or an
absent field is what these pin, never a value.

| File | Call | What it pins |
|---|---|---|
| `auth-me.json` | `auth.me` | `privilege.roles` really is ejson-wrapped as `{"$set": [...]}` — the one part of this shape already known to have been wrong |
| `systemdataset-config.json` | `systemdataset.config` | the four field names, and `pool_set` true when a pool was chosen |
| `docker-config-{25.10,27}.json` | `docker.config` | `pool` and `dataset` (`<pool>/ix-apps`) on 25.10.7 and 27.0.0-RC.1; 27 renamed the registry-mirror fields beside them (#345). |
| `docker-config-unset-{25.10,27}.json` | the same, after `docker.update {"pool": null}` | an Apps service with no pool nulls **both** `pool` and `dataset` — the confirmed clear, not a missing answer (#345) |
| `pool-scrub-query.json` | `pool.scrub.query` | `pool_name` beside the numeric `pool`; `schedule` is a plain cron object (`dow` "7" = Sunday) (#236) |
| `pool-snapshottask-query.json` | `pool.snapshottask.query` | `dataset`, and `begin`/`end` on the schedule (#236) |
| `replication-query.json` | `replication.query` | an automatic replication carries `schedule: null` and fires with `periodic_snapshot_tasks[].schedule` (#236) |
| `cronjob-query.json` | `cronjob.query` | the literal `command` and the cron `schedule` (#236) |
| `core-get-jobs.json` | `core.get_jobs [["method","in",[...]]]` | a scheduled scrub is a `pool.scrub.scrub` job with `credentials: null` (cron's `pool.scrub.run` is not a job); a cron job's scheduled run is `cronjob.run [id, true]`, also `null`; a REST login's run carries `LOGIN_PASSWORD` and the username; a shell `midclt` job reads `null` here once its session closed, though the live event named `UNIX_SOCKET` root (#237) |
| `core-get-jobs-27.json` | `core.get_jobs` over JSON-RPC as a full admin, 27.0.0, 2026-12-10 | cron's `pool.scrub.run` now starts `zpool.scrub.run`, arguments `[{"pool_name": ..., "threshold": ...}]`, `credentials: null` live too; one that is not yet due still runs as a job that finishes at once. The UI's manual scrub is `pool.scrub [<id>, "START"]`, which starts `pool.scrub.scrub [<name>, "START"]` |
| `disk-query-pools.json` | `disk.query [] {"extra": {"pools": true}}` | `devname` is a bare kernel name; `pool` is set only with the extra; non-members (free disks, a phantom `fd0`) are in the result; the boot pool member carries a pool and no `zfs_guid` |
| `disk-query-pools-nvme.json` | the same call, 25.10.7, 2026-11-25, with the qemu NVMe and SD disks the `zpool/` README's `status-nvme-*` row describes (#277) | an NVMe row's `devname` is the **namespace** (`nvme0n1`), never the controller, so it is the key `ParentDevice` joins a vdev to; `bus` is `UNKNOWN` and `subsystem` `nvme`. The kernel's `nY` is not the namespace id: `lunid` puts `nvme1n1` at nsid 2 and `nvme1n2` at nsid 1. `mmcblk0` is listed with no pool (it was pooled after this call). `pool2` had failed to import on that instance, and its members, like the free disks, carry a `zfs_guid` and no `pool` |
| `disk-query-hddstandby.json` | the same call, after `disk.update <sdi> {"hddstandby": "30"}` | a set HDD Standby is the **string** `"30"`, never a number — a number would fail the whole decode and with it discovery; the default is `"ALWAYS ON"` (#291) |

| `app-query.json` | `app.query [] {"select": ["name", "active_workloads"]}` | container id → app via `active_workloads.container_details[]`, with the full 64-char `id`, `service_name` and `image`; the `select` is honoured at the top level and `active_workloads` comes back whole (#232). One catalog app (Syncthing, `stable`). `active_workloads.networks` was dropped when deriving: it carries the Docker bridge's subnets and nothing reads it |

`auth.me` here is the root session `midclt` uses, not the probe's
`READONLY_ADMIN` key: the envelope is the same, the role list is not.

## Managed-remedy captures (#429)

Captured 2026-11-04 on both VM rigs, TrueNAS SCALE 25.10.7 and 27.0.0-RC.1, for
the NAS-137887 remedy (#424, #425). Each file is a list of steps,
`{via, method, params, result | error}`: `via` says whether the call went through
`midclt` as root or over `wss://…/api/current` as an API key whose user held only
the named role. `result` is what middleware returned (`midclt` prints a bool as
Python `True`; it is stored as JSON `true`). `error` is the JSON-RPC error object
verbatim except `data.trace`, cut to its `class` (25.10 also sends `frames`, 27 does
not; both send `formatted` and `repr`). From job records, `exception` and `exc_info`
were dropped where set, and the throwaway test user and its session id were replaced
by `swremedy` and a placeholder UUID.

| File | Calls | What it pins |
|---|---|---|
| `remedy-initshutdownscript-{25.10,27}.json` | create → query by `comment` → delete → query | `COMMAND`/`POSTINIT`/`timeout` echo back as sent; `script` comes back `""`; `comment` (max 255) is the tag field and is filterable |
| `remedy-cronjob-{25.10,27}.json` | create ×2 → query by `description` → `cronjob.run` → `core.get_jobs` → delete ×2 → query | the two schedules as stored (`dow` `"1-6"` and `"0"`); `description` is the tag field; `stdout`/`stderr` `true` means **hidden**; `cronjob.run` returns a job id and the job's `result` is `null`. 25.10's last step: deleting a missing id returns `true` |
| `remedy-rpc-{25.10,27}.json` | the same methods over the API, as a `READONLY_ADMIN` key and as a `SYSTEM_CRON_WRITE` key | `READONLY_ADMIN` queries both and gets `-32001`/`EACCES` on every write and on `run`; validation is `-32602`/`EINVAL` with `data.extra` as `[field, message, errno]`; `cronjob.run` of a missing id returns a job id and only the job fails (`ENOENT`); a missing id's `cronjob.delete` is `true` on 25.10 and `-32602` (`reason` `[ENOENT]`, class `InstanceNotFound`) on 27, while `initshutdownscript.delete` is `true` on both; a job run by a key carries `credentials.type` `API_KEY` |

## Rig captures over the probe's own key (#279, #439)

Captured 2026-11-07 on both VM rigs, 25.10.7 and 27.0.0-RC.1, over
`wss://…/api/current` as the probe's `READONLY_ADMIN` key, not `midclt`.

| File | Call | What it pins |
|---|---|---|
| `api-key-query-{25.10,27}.json` | `api_key.query` | the probe's key with `expires_at: null` beside one created with an expiry 30 days out, `{"$date": ms}`; 27 adds the SCRAM fields, every secret masked as `********` (#279) |
| `dataset-attachments-internal-{25.10,27}.json` | `pool.dataset.attachments` on `.system`, `ix-apps`, an `ix-apps` child and (25.10, Incus configured) `.ix-virt` | each is `-32602` with reason `[ENOENT] … does not exist`: middleware hides them, so the sweep must not ask. Steps as in the remedy captures, trace cut to its `class` (#279) |
| `dataset-attachments-ix-applications-{25.10,27}.json` | `pool.dataset.attachments` on `pool1/ix-applications`, its child `releases`, and `pool1/foobar` | captured 2026-11-17: a pre-25.04 apps leftover, recreated with `zfs create` and destroyed after, is `[ENOENT]` like `ix-apps` (middleware matches the name); `pool1/foobar` answers, so the key could ask (#279) |
| `system-info-{25.10,27}.json` | `system.info` | `version` is the bare release, `25.10.7` / `27.0.0` (#439); the 27 file is from 27.0.0, see below |
| `system-host-id-{25.10,27}.json` | `system.host_id` | a bare 64-character hex string, readable by `READONLY_ADMIN` (#439) |
| `{rsynctask,cloudsync}-query-{25.10,27}.json` | `rsynctask.query`, `cloudsync.query` | the description field is `desc` for rsync and `description` for cloud sync, beside `path`, `enabled` and a plain cron `schedule`; 27 adds `dataset` and `relative_path`; credentials come back expanded with every secret `********` (#323) |
| `cloud-backup-query-{25.10,27}.json` | `cloud_backup.query` | captured 2026-11-17 against an `rclone serve s3` stand-in on the guest, mid-run: the description field is `description`, beside `path`, `enabled` and a plain cron `schedule`; 27 adds `dataset` and `relative_path` as for cloud sync; the running `job` comes back embedded; every credential and repository secret is `********` (#323) |

## 25.04.2.6 (#486)

Captured 2026-11-22 on the 25.04 rig by the same steps as the 25.10 and 27 files above.
Only the files where 25.04 differs from 25.10 are kept, so future code that reads a field
25.04 lacks fails a test:

- `api-key-query-25.04.json`: no `revoked_reason`.
- `docker-config-25.04.json`: no `secure_`/`insecure_registry_mirrors`.
- `cloudsync-query-25.04.json`: `credentials.provider` is the masked string `"********"`,
  not an object.
- `cloud-backup-query-25.04.json`: no `attributes.storage_class` or `cache_path`. Read
  against an `rclone serve s3` stand-in, not running, so `job` is `null`.
- `rsynctask-query-25.04.json`: `ssh_credentials.attributes` is an **unmasked object** to a
  `READONLY_ADMIN` key (host, user, key-pair id, host keys), not a string. The host keys
  were replaced by one placeholder when deriving.
- `dataset-attachments-ix-applications-25.04.json`: a bare `<pool>/ix-applications`
  answers (25.04 filters `/ix-applications/`, children only); its child is `[ENOENT]`.

Everything else matched 25.10 and was not kept. That covers `system.info`, `system.host_id`,
`docker.config` with no pool, attachments on `.system`/`ix-apps`, and the remedy steps as
root, `READONLY_ADMIN` and `SYSTEM_CRON_WRITE`, including deleting a missing id (`true`, as on 25.10).

## 27.0.0 (#488)

Captured 2026-12-10 on the 27.0.0 rig by the same steps as the 27.0.0-RC.1 files. Every shape
matched RC.1, so only `system-info-27.json` was replaced, since its `version` now reads `27.0.0`
(`27.0.0-RC.1` on the RC). The other RC.1 files stay. That covers `api_key.query`,
`system.host_id`, `docker.config` with and without a pool, the attachment errors, the three
path-task queries with the same secrets masked, and the remedy steps as root and as
`READONLY_ADMIN`.

The `SYSTEM_CRON_WRITE` steps could not be repeated. On 27.0.0 `privilege.create` takes only
the built-in group roles, such as `READONLY_ADMIN` or `FULL_ADMIN`. A `SYSTEM_CRON_WRITE`
privilege fails with `[EINVAL] privilege_create.roles.0: Using custom privilege sets is
deprecated and will be removed in TrueNAS 28.`
