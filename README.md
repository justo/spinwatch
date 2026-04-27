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

```
[Drives + kernel] → [Daemon (Go)] ──writes──► [SQLite] ◄──reads── [Web server (Bun/Hono)] → [Browser]
                                                  ▲
                                            ◄──config──┘
```

Two containers, one shared SQLite volume:

| Container | Language | Role |
|---|---|---|
| `spinwatchd` | Go | Polls disk states, captures fatrace output, attributes wakes, writes events |
| `spinwatch-web` | Bun + Hono | REST API + SSE stream + serves frontend dashboard |

The daemon requires `--privileged` (fatrace needs kernel-level filesystem event access).
The web server is unprivileged and can run on any port.

Config lives in SQLite — the web UI writes it, the daemon polls it on each cycle. No direct container-to-container communication.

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
# Daemon
cd daemon && go run ./cmd/spinwatchd

# Web
cd web && bun dev
```

---

## Disk layout (example — update in config UI)

| Device | Pool | Label |
|---|---|---|
| /dev/sdb | artemis | artemis-1 |
| /dev/sdc | artemis | artemis-2 |
| /dev/sde | artemis | artemis-3 |
| /dev/sdd | tank | tank-1 |
| /dev/sdf | tank | tank-2 |

---

## Data collected

- **Disk state transitions** — every standby ↔ active change, timestamped
- **Wake events** — waker PID, process name, file path, Docker container (if applicable), attribution confidence
- **Load cycle counts** — polled from SMART on each wake (non-waking read)
- **Config** — watched devices, poll interval, retention period

No data leaves the container. SQLite file lives on a named volume you control.
