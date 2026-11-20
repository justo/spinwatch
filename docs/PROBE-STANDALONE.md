# Running the Probe Standalone

The probe container can run on its own, with no core server or database. It is useful
for checking drive detection and event capture directly on the NAS before deploying the
full stack.

## What you get

The full probe API (`src/probe/openapi.yaml` is the contract; `docs/REQUIREMENTS.md`
summarises it), over a TCP port protected by an API key. The routes most useful by hand:

| Route | What it answers |
|---|---|
| `GET /drives` | Every monitored drive: model, serial, pool, and its power state from CHECK POWER MODE |
| `GET /pools` | `zpool status` per pool, each leaf with its state, counters and role |
| `GET /events/query` | File activity from the sliding buffer (fanotify) around a time |
| `GET /zfs/activity`, `GET /zfs/txgs` | Scrub, resilver and trim activity; txg flushes that wrote dirty data |
| `GET /diskstats/query` | Completed platter I/O per drive, from `/proc/diskstats` |
| `GET /journal/query` | Host daemon journal lines in a window |
| `GET /info` | Watch paths, mount table, monitored devices, discovery state and the preflight verdict |
| `GET /metrics` | Event-buffer counters |
| `GET /diagnostics` | The full preflight report and platform connection detail |
| `POST /loglevel?level=debug` | Change the log level without a restart |
| `GET /health` | Liveness only: a bare `200` with an empty body. The one route that needs no key |

Since #88, `/health` carries nothing else. What it used to return moved behind the key:
watch paths and the mount table to `/info`, buffer counters to `/metrics`, and preflight
detail to `/diagnostics`.

## Running

The standalone compose file pulls the published image from GHCR, so there is nothing to
build or copy. Put [`infra/docker-compose.probe.yml`](../infra/docker-compose.probe.yml)
somewhere on the NAS and, beside it, a `.env` file (so the keys stay out of your shell
history):

```bash
API_KEY=choose-a-long-random-value
PLATFORM_HOST=host.docker.internal
PLATFORM_API_USER=myuser
PLATFORM_API_KEY=1-xxxx
```

Then start it from that directory:

```bash
docker compose -f docker-compose.probe.yml up -d
```

The probe finds pool members through TrueNAS's `disk.query`, so it needs a read-only
TrueNAS API key (a `READONLY_ADMIN` user, as in [`docs/AUTH.md`](AUTH.md)). Without one
it starts, and `/health`, `/info`, `/metrics`, `/diagnostics` and `/loglevel` answer, but
the functional routes return 503: `discovery pending` at first, then, after about 90
seconds, `unmet dependencies` (diagnostic mode). `/diagnostics` says why. A key can also
be installed without a restart, since that route stays open in diagnostic mode:

```bash
curl -X PUT -H "X-API-Key: <api-key>" -H "Content-Type: application/json" \
  -d '{"host":"host.docker.internal","username":"myuser","api_key":"1-xxxx"}' \
  http://<nas-ip>:7072/platform/credential
```

To stop it, or to follow its log:

```bash
docker compose -f docker-compose.probe.yml down
docker compose -f docker-compose.probe.yml logs -f
```

To run a probe you built yourself, overlay the build file from `infra/` in a checkout of
this repository (it builds from the source tree, so it does not work from a copied
compose file): `docker compose -f docker-compose.probe.yml -f docker-compose.build.yml up --build probe`.

## A debug port on a full install

The full app (`infra/docker-compose.yml`) publishes no probe port: `core` reaches the
probe over a Unix socket. To reach the probe's API directly on a full install, add
these to the `probe` service and redeploy. The probe does not open the port unless
both variables are set, and every route but `/health` needs the key.

```yaml
    ports:
      - "127.0.0.1:7072:7072"
    environment:
      DEBUG_PORT: "7072"
      API_KEY: choose-a-long-random-value
```

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `API_KEY` | *(none)* | Required. Without it the compose file refuses to start; requests without it get 401. |
| `PLATFORM_HOST` | *(none)* | `host.docker.internal` for the NAS the probe runs on. |
| `PLATFORM_API_USER` | *(none)* | The TrueNAS user the key belongs to. |
| `PLATFORM_API_KEY` | *(none)* | A read-only TrueNAS API key. Set all three or none. |
| `PLATFORM_AUTH_MECH` | `auto` | `scram` or `plain` to pin it; see `src/probe/AGENTS.md`. |
| `PLATFORM_TLS_SKIP_VERIFY` | `true` | TrueNAS ships a self-signed certificate. |
| `PROBE_PORT` | `7072` | Host port to expose the API on. |
| `LOG_LEVEL` | `info` | Set to `debug` for verbose output. |
| `SPINWATCH_TAG` | `latest` | Image tag; pin a `sha-<short>` tag to hold a version. |
| `SPINWATCH_PACKAGE_SUFFIX` | *(none)* | `-dev` with a `sha-<short>` tag to run a dev image. |

Set them in the `.env` file beside the compose file. The compose file passes only these
into the container; any other probe variable from `src/probe/AGENTS.md` has to be added
to its `environment:` block first.

## Making requests

Replace `<nas-ip>` with your NAS IP or hostname and `<api-key>` with your `API_KEY`. Use
either header form:

```bash
# Every monitored drive and its power state
curl -H "X-API-Key: <api-key>" http://<nas-ip>:7072/drives

# File activity in the 60s window around now
curl -H "X-API-Key: <api-key>" \
  "http://<nas-ip>:7072/events/query?woken_at=$(date +%s)&window_seconds=60&paths=/mnt/tank"

# What the probe is watching, and whether preflight passed
curl -H "X-API-Key: <api-key>" http://<nas-ip>:7072/info

# Liveness (no key needed): 200 with an empty body
curl -i http://<nas-ip>:7072/health
```

The bearer form works too: `curl -H "Authorization: Bearer <api-key>" …`.

## Notes

- The probe needs `CAP_SYS_ADMIN` + `CAP_SYS_RAWIO` + `CAP_SYS_PTRACE`, `apparmor:unconfined`, `pid: host`, `cgroup: host`, `device_cgroup_rules` for block and character devices, and access to `/dev` and `/mnt`. The compose file sets all of these, and does not use `privileged: true` (#148).
- `cgroup: host` is what makes `/proc/<pid>/cgroup` report host-absolute paths (`/system.slice/<unit>.service`). In Docker's default *private* cgroup namespace the kernel renders that path relative to the probe's own cgroup — one `/..` per level up to the common ancestor — which cannot be resolved back without knowing that ancestor. Without it, unit-anchored attribution silently stops matching, and the unit shown in the UI is a path that does not exist on the host. It is a namespace mode, not a capability.
- Host tools (`zpool`, `zfs`, `hdparm`, `journalctl`, `smbstatus`, `openSeaChest_PowerControl`) are the **host's**, run via `nsenter` into PID 1's mount namespace rather than bundled, so the ZFS userland always matches the host's kernel module. Only `smartctl` is bundled, and it reads drive identity alone; the power state is one CHECK POWER MODE command the probe sends itself (#407).
- The probe monitors every rotational pool member, discovered from TrueNAS's `disk.query`. This requires the drives to already be imported into a pool.
- If the probe logs `cannot enter the host mount namespace`, it is missing `pid: host`, `CAP_SYS_ADMIN`, `CAP_SYS_PTRACE` or `apparmor:unconfined` — *every* host command is failing, not just the one in the message. `a host binary the probe depends on is missing` means the opposite: the namespace is reachable but the host doesn't ship the tool. Neither means "your pools aren't imported."
- Container names in event attribution come from TrueNAS' `app.query` over the platform API key; the Docker socket is not used. A container started outside the Apps system is reported by id only.
