## Commands

```bash
go test ./...
go build ./cmd
```

## What this is, and why it is not in the probe

`spinwatch-devtools` serves the live-validation samplers in `tools/samplers/`
(#271) over a Unix socket. It ships **inside the probe image** as a second
binary and is started only by `infra/docker-compose.devtools.yml`, which
overrides the entrypoint on a separate service.

It is a **separate Go module**, and that is the load-bearing decision rather
than a packaging detail. The probe's `internal/hostcmd/boundary_test.go` walks
its own module root and fails if `os/exec` is imported anywhere but `hostcmd` —
the property being protected is that `hostcmd/commands.go` is the complete,
readable answer to "what can the privileged probe run?". Sampler scripts are
open-ended by nature, so putting a script runner in `hostcmd` would have kept
the letter of that rule and destroyed the thing it exists for. A separate module
means the probe needs **no exception**: its manifest is intact, its binary
contains no sampler code, and nothing in the poll loop has a path to one.

The gate is the service's existence, not a flag. No devtools service means no
socket, so core's `/api/samplers` 404s and the UI omits the page and its nav
entry. There is deliberately no environment variable — a second gate that could
disagree with the first is worse than one.

This is **isolation and auditability, not privilege reduction.** While running,
the container needs the same `nsenter` reach as the probe. Its compose service
is narrower where it can be (no `/mnt`, no docker socket, no logs volume, no
`cgroup: host`), but anyone who reaches its socket is root on the host — which
is why it lives on a volume only core mounts, behind core's mandatory auth.

## Key files

| File | Purpose |
|---|---|
| `internal/run/` | The only package that executes anything; `boundary_test.go` mirrors the probe's rule so "what can devtools run?" also has one answer. No caller supplies a path: `Sampler(root, group, id)` validates the id against a narrow pattern and composes `root/group/id.sh` from its own constants, so no request-supplied string reaches the filesystem. Runs with an empty environment except `PATH` — the probe's env carries the TrueNAS API key and a sampler has no business seeing it. Output is capped at 1 MiB and the run at 2 minutes; a non-zero exit still returns output, because "the host binary is not installed" is the finding, not a failure to report one |
| `internal/samplers/` | Reads the baked-in directory and parses each script's `SAMPLER`/`ISSUE`/`WAKES-DRIVES`/`WHY` header. A malformed header is a hard error, never a skip: a sampler that silently vanishes from the page is indistinguishable from one nobody wrote, which is the failure this whole mechanism exists to prevent. `WAKES-DRIVES` has no default for the same reason — whether a script spins an idle disk up is the one fact an author must state out loud, and "unset" would render as the safe answer on a page whose job is to warn. `pending/` is the queue and empties itself; `kept/` is what earned a re-run after a TrueNAS upgrade or a new drive model |
| `internal/server/` | `GET /samplers`, `POST /samplers/{id}/run`, `GET /health` over a Unix socket at 0600. The run route is POST-only on purpose — the method is the difference between reading the queue and executing a script as root. Membership in the on-disk registry is the authorisation: the group comes from the registry, never from the request |
| `cmd/main.go` | Serves until SIGTERM. Docker supervises it, so a crash restarts the service without touching the probe |

## Environment variables

| Variable | Default | Notes |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/devtools.sock` | Must be on a volume core also mounts |
| `SAMPLER_ROOT` | `/usr/local/share/spinwatch/samplers` | Where the Dockerfile puts `tools/samplers/` |
