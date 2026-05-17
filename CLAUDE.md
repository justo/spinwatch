# CLAUDE.md

## Commands

### Task runner (from repo root)
```bash
task build          # build all services
task test           # test all services
task dev            # start web + frontend with hot reload
task infra:deploy   # build images and ship to TrueNAS
```

### Probe (Go)
```bash
cd probe
go test ./...
go build ./cmd
```

### Web (Bun + Hono — includes the in-process poll loop)
```bash
cd ts/web
bun test
bun run src/index.ts   # needs DB_PATH; set PROBE_SOCKET to enable the poll loop
```

### Frontend (Vite + React)
```bash
cd ts/frontend
bun run vitest run
bun run dev            # proxies /api to localhost:3000
bun run build          # → dist/
```

### Docker
```bash
docker compose -f infra/docker-compose.yml up -d
docker compose -f infra/docker-compose.yml -f infra/docker-compose.build.yml build
```

### Bun workspace (install all JS deps at once)
```bash
cd ts
bun install
```

## Architecture

Two containers:

```
probe  (privileged)     CAP_SYS_ADMIN + CAP_SYS_RAWIO + pid:host + /dev + /mnt
web    (unprivileged)   poll loop + SQLite + REST/SSE + frontend static files
```

- `probe` exposes `GET /drives`, `GET /events/query`, `GET /health` over `/run/spinwatch/probe.sock`
- `web` runs an in-process poll loop that calls the probe, detects state transitions, writes wake events + attributions to SQLite directly, and emits SSE
- `web` also owns the browser API + frontend static file serving

See `docs/REQUIREMENTS.md` for the full API spec.

## Key files

| File | Purpose |
|---|---|
| `probe/internal/drives/smartctl.go` | smartctl wrapper — State(), Inventory() |
| `probe/internal/drives/pool.go` | blkid + zfs list — DiscoverPools(), DiscoverWatchPaths() |
| `probe/internal/events/buffer.go` | Sliding event window (fixed-capacity circular buffer) |
| `probe/internal/events/capture/fanotify_linux.go` | fanotify listener (CAP_SYS_ADMIN) |
| `probe/internal/events/attribution/attribution.go` | ContainerID() via /proc/{pid}/cgroup |
| `probe/internal/server/server.go` | HTTP API over Unix socket |
| `ts/web/src/poller/probe-client.ts` | HTTP client for the probe (Unix socket or TCP) |
| `ts/web/src/poller/state-machine.ts` | normalizePowerMode, isSleep, per-device last-state tracker |
| `ts/web/src/poller/attribution.ts` | Group probe events → WakeAttribution[] with confidence rating |
| `ts/web/src/poller/loop.ts` | Poll loop — fetch /drives, registerDisk, detect transitions, insertWake, SSE |
| `ts/web/src/db/index.ts` | SQLite helpers — openMemoryDb() for tests, openDb() for prod |
| `ts/web/src/db/schema.sql` | DB schema — disks keyed by serial, pool_memberships time-bounded |
| `ts/web/src/routes/api.ts` | Browser-facing REST + SSE |
| `ts/shared/src/index.ts` | Shared TypeScript types (web + frontend) |

## Environment variables

| Variable | Default | Used by |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/probe.sock` | probe |
| `EVENT_BUFFER_CAPACITY` | `10000` | probe |
| `DEVICES` | — | probe — optional comma-separated allowlist |
| `DEBUG_PORT` | — | probe — also serve full API on TCP if set |
| `API_KEY` | — | probe — require this key on the TCP port (Bearer / X-API-Key); /health exempt |
| `PROBE_SOCKET` | `/run/spinwatch/probe.sock` | web — Unix socket path to the probe; if unset, the poll loop is disabled |
| `PROBE_TCP_URL` | — | web — alternative to `PROBE_SOCKET` (e.g. `http://probe:7072`) |
| `PROBE_API_KEY` | — | web — `X-API-Key` value sent with `PROBE_TCP_URL` requests |
| `POLL_INTERVAL_SECONDS` | — | web — overrides DB `poll_interval_seconds` if set |
| `DB_PATH` | `/data/spinwatch.db` | web |
| `PORT` | `3000` | web |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | probe |

## Issue tracking

Project todos, bugs, and features are tracked as GitHub issues at **https://github.com/justo/spinwatch/issues**.

Use the GitHub MCP tools to manage issues during sessions:
- Look up existing issues before starting work on a known bug or feature
- Reference issue numbers in commit messages (e.g. `fixes #2`, `closes #4`)
- Open new issues for bugs or scope discovered mid-session rather than adding to local markdown files
- Close issues via MCP when work is complete, or note partial progress in a comment

If the GitHub MCP tool fails (auth error, timeout, etc.), **stop and ask the user what to do**. Do NOT fall back to the `gh` CLI or any other tool as a substitute.

Do not maintain separate task lists in memory files or markdown — GitHub issues are the source of truth.

## Agent-driven development process

Every coding task must follow this process — no exceptions.

### 1. Identify applicable repo-local agents

Before writing any code, scan `.claude/agents/` and select every agent whose description matches the work.

#### Tier 1 — Reach for these first

| Agent | Category | When to use |
|---|---|---|
| `Explore` | Search | Any broad codebase search — "find all X", "where is Y defined" |
| `golang-pro` | Backend | Non-trivial Go work in the probe (concurrency, fanotify, performance, error handling) |
| `typescript-pro` | Frontend | Advanced type patterns, generics, strict-mode compliance, shared types |
| `react-specialist` | Frontend | React component patterns, hooks, state management (Zustand etc.) in `ts/frontend` |
| `devops-engineer` | Infra | Docker, Taskfile, CI, TrueNAS deploy changes |
| `docker-expert` | Infra | Dockerfile optimization, multi-stage builds, image security |
| `database-architect` | Data | Schema changes, migration design, SQLite query patterns |
| `monitoring-specialist` | Observability | Metrics/alerting patterns — SpinWatch *is* a monitoring tool |
| `sre-engineer` | Reliability | SLOs, error budgets, poll-loop reliability, fault tolerance |
| `ui-ux-designer` | Design | Dashboard UI review, accessibility, design critique on React components |
| `ui-ux-tester` | Testing | Browser-driven UI/UX flow testing, defect hunting (requires Chrome MCP) |
| `qa-expert` | Testing | Test strategy decisions, coverage analysis |
| `test-automator` | Testing | Building/extending test frameworks, writing test suites, CI integration |
| `architect-review` | Architecture | SOLID compliance, service boundary review, cross-cutting design decisions |
| `feature-dev:code-architect` | Architecture | Designing a new feature before writing code |
| `feature-dev:code-explorer` | Architecture | Understanding an unfamiliar subsystem before modifying it |
| `feature-dev:code-reviewer` | Architecture | Post-implementation review pass, especially before a commit |
| `task-decomposition-expert` | Planning | Large or ambiguous requests needing a structured plan first |
| `Plan` | Planning | Implementation strategy for a well-defined feature |
| `search-specialist` | Research | Researching libraries, fanotify/ZFS behaviour, external API patterns |
| `documentation-expert` | Docs | Writing or updating docs, API references |

#### Tier 2 — Situational

| Agent | Category | When to use |
|---|---|---|
| `performance-engineer` | Perf | Poll-loop latency, event buffer throughput, profiling |
| `penetration-tester` | Security | API security review if probe TCP port is ever exposed |
| `chaos-engineer` | Reliability | Failure injection / resilience validation |
| `debugger` | Debug | Complex bugs needing systematic root-cause analysis |
| `codebase-orchestrator` | Architecture | Repo-wide refactors with approval gates |
| `context-manager` | Coordination | Long multi-agent sessions needing state preservation |
| `multi-agent-coordinator` | Coordination | Orchestrating 3+ agents working concurrently |
| `workflow-orchestrator` | Coordination | Complex multi-step business process automation |
| `agent-installer` | Meta | Browse/install new agents from the awesome-claude-code-subagents repo |

> `frontend-design` is a *skill* (not an agent) — invoke it with the Skill tool to change how inline UI work is approached. Use `ui-ux-designer` as a subagent for a dedicated review/critique pass on existing UI.

### 2. Plan the agent dispatch

Identify which tasks are independent and can run in parallel. Propose the dispatch plan to the user and get confirmation before dispatching. A typical frontend feature looks like:

1. **Main thread**: install dependencies, any shared setup
2. **Parallel**: one agent per independent slice/module
3. **Sequential**: compose/wire after parallel agents complete
4. **Review**: `architect-review` or `feature-dev:code-reviewer` for a final pass on non-trivial changes

---

## Guidelines

- Give brief status updates when working on a long task; don't go silent for more than ~30 seconds.
- NEVER commit or push automatically. Only when explicitly asked, and only once per request.
- Commit messages must be concise — a short subject line plus at most one paragraph of body.
- NEVER reference real pool names, device paths, hostnames, application names, or any other identifiers discovered through local testing (e.g. from inspecting the live DB or NAS output). Use fictional placeholders instead — `tank` is acceptable as a ZFS convention, but anything else (pool names, app container names, NAS hostnames, serial numbers, etc.) must use generic examples like `pool2`, `mypool`, `foobar`, or similar.
