# SpinWatch

**HDD spin-down monitoring and wake attribution for TrueNAS Scale (and any Linux NAS).**

SpinWatch tells you:
- Which drives are currently spinning vs. parked
- How many times each drive has woken up today / this week
- *What* woke each drive — process name, file path, and Docker container if applicable
- Historical park/wake timelines per drive

It does not spin drives down itself. That's the OS's job. SpinWatch just watches, records, and explains.

---

## Architecture

Two containers, one shared Unix socket volume:

```
┌─────────────────────────────────────────────────┐
│  sidecar  (privileged)                          │
│  CAP_SYS_ADMIN + CAP_SYS_RAWIO + /dev access   │
│                                                 │
│  • fanotify listener → sliding event window     │
│  • smartctl / blkid / zfs list wrappers         │
│  • HTTP over Unix socket                        │
│    /run/spinwatch/sidecar.sock                  │
└────────────────────────┬────────────────────────┘
                         │ Unix socket
┌────────────────────────▼────────────────────────┐
│  app  (unprivileged)                            │
│                                                 │
│  • Bun / Hono — serves frontend + REST + SSE    │
│  • Poll loop — detects transitions, queries     │
│    sidecar, writes SQLite, fans out SSE         │
│  • SQLite — owns all persistence                │
└─────────────────────────────────────────────────┘
```

| Container | Language | Role |
|---|---|---|
| `sidecar` | Go | Privileged sensor — fanotify events, smartctl drive states, blkid pool discovery |
| `app` | Bun + Hono | Unprivileged — poll loop, SQLite, REST/SSE, frontend dashboard |

---

## Quick start (Docker Compose)

```bash
git clone https://github.com/yourname/spinwatch
cd spinwatch
cp .env.example .env          # edit SPINWATCH_PORT if needed
docker compose up -d
open http://your-nas-ip:7070
```

On TrueNAS Scale: deploy via **Apps → Custom App**, pointing at this compose file.

---

## Development

See [PLAN.md](./PLAN.md) for the full phased build plan and current status.

```bash
# Sidecar (Go)
cd sidecar && go build ./cmd

# App (Bun)
cd web && bun run src/index.ts
```

---

## Disk layout (example — auto-discovered from blkid + zfs list)

| Device | Pool | Model family |
|---|---|---|
| /dev/sda | artemis | HGST Deskstar NAS |
| /dev/sdb | artemis | HGST Deskstar NAS |
| /dev/sdf | artemis | HGST Deskstar NAS |
| /dev/sdd | tank | Seagate Exos ST18000NT001 |
| /dev/sde | tank | Seagate Exos ST18000NT001 |

Drive discovery is automatic — the sidecar runs `blkid` + `zfs list` at startup to find all ZFS pool member devices and their mount points.

---

## Data collected

- **Disk state transitions** — every standby ↔ active change, timestamped
- **Wake events** — waker PID, process name, file path, Docker container (if applicable)
- **Load cycle counts** — polled from SMART on each wake (non-waking read)
- **Config** — watched devices, poll interval, retention period

No data leaves the container. SQLite file lives on a named volume you control.
