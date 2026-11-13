# Running the Probe Standalone

The probe container can run in isolation — no daemon, core server, or database required. This is useful for testing drive detection and event capture directly on the NAS before deploying the full stack.

## What you get

- `GET /drives` — all discovered drives with model, serial, pool membership, and power state (via smartctl)
- `GET /events/query` — file activity events from the sliding buffer (fanotify)
- `GET /health` — liveness check, buffer stats, watch paths (no auth required)

The API is served over a TCP port exposed on all interfaces, protected by an API key.

## Prerequisites

The probe image must already be loaded into Docker on the NAS. Use `deploy.sh` from your dev machine — it builds the image and ships it along with both compose files:

```bash
./deploy.sh [truenas-host]   # e.g. ./deploy.sh nas.local
```

Then on the NAS:

```bash
sudo /mnt/pool2/spinwatch/remote-load.sh
```

## Running

SSH into the NAS and run from the spinwatch directory:

```bash
cd /mnt/pool2/spinwatch

API_KEY=mypassword docker compose -f docker-compose.probe.yml up -d
```

To stop:

```bash
docker compose -f docker-compose.probe.yml down
```

View logs:

```bash
docker compose -f docker-compose.probe.yml logs -f
```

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
| `API_KEY` | *(none)* | Required. Requests without this key get 401. |
| `PROBE_PORT` | `7072` | Host port to expose the API on. |
| `LOG_LEVEL` | `info` | Set to `debug` for verbose output. |

Set variables in the shell or in a `.env` file in the same directory.

## Making requests

Replace `<nas-ip>` with your NAS IP or hostname. Use either header form:

```bash
# List all drives and their power state
curl -H "X-API-Key: mypassword" http://<nas-ip>:7072/drives

# Query file activity in the 60s window around a wake event
curl -H "X-API-Key: mypassword" \
  "http://<nas-ip>:7072/events/query?woken_at=$(date +%s)&window_seconds=60&paths=/mnt/tank"

# Liveness check (no auth needed)
curl http://<nas-ip>:7072/health
```

Bearer token form also works:

```bash
curl -H "Authorization: Bearer mypassword" http://<nas-ip>:7072/drives
```

## Notes

- The probe needs `CAP_SYS_ADMIN` + `CAP_SYS_RAWIO` + `CAP_SYS_PTRACE`, `apparmor:unconfined`, `pid: host`, `cgroup: host`, `device_cgroup_rules` for block and character devices, and access to `/dev` and `/mnt`. The compose file sets all of these, and does not use `privileged: true` (#148).
- `cgroup: host` is what makes `/proc/<pid>/cgroup` report host-absolute paths (`/system.slice/<unit>.service`). In Docker's default *private* cgroup namespace the kernel renders that path relative to the probe's own cgroup — one `/..` per level up to the common ancestor — which cannot be resolved back without knowing that ancestor. Without it, unit-anchored attribution silently stops matching, and the unit shown in the UI is a path that does not exist on the host. It is a namespace mode, not a capability.
- The **host** must provide `zpool`, `hdparm`, and `journalctl` — the probe runs them via `nsenter` into PID 1's mount namespace rather than bundling its own copies, so the ZFS userland always matches the host's kernel module. Any TrueNAS SCALE install has all of these. Only `smartctl` is bundled in the image (a newer version than TrueNAS ships, for granular power-state detection).
- The probe monitors every rotational pool member, discovered from TrueNAS's `disk.query`, so it needs the platform API key (`PLATFORM_*`, or one installed by core). This requires the drives to already be imported into a pool.
- If the probe logs `cannot enter the host mount namespace`, it is missing `pid: host`, `CAP_SYS_ADMIN`, `CAP_SYS_PTRACE` or `apparmor:unconfined` — *every* host command is failing, not just the one in the message. `a host binary the probe depends on is missing` means the opposite: the namespace is reachable but the host doesn't ship the tool. Neither means "your pools aren't imported."
- The `/health` endpoint is always unauthenticated — useful for a quick liveness check without credentials.
- Container names in event attribution come from TrueNAS' `app.query` over the platform API key; the Docker socket is not used. A container started outside the Apps system is reported by id only.
