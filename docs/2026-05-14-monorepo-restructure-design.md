# Monorepo Restructure Design

**Date:** 2026-05-14  
**Status:** Superseded — the `probe/` + `ts/` split described here was replaced by `src/probe/` + `src/core/` (see the repository layout in `README.md`). Kept as the record of the original restructure; its paths no longer resolve.

## Overview

Restructure the repository to give every category of file a clear, predictable home. The primary goals are: eliminate root-level clutter, co-locate all TypeScript/JavaScript packages, consolidate all infra/deployment files, and introduce Taskfile as a unified task runner that replaces ad-hoc bash scripts.

## Directory Structure

```
spinwatch/
├── probe/                      # Go service (privileged sidecar)
│   └── Taskfile.yml
├── ts/                         # Bun workspace root — all JS/TS
│   ├── package.json            # workspaces: ["web", "frontend", "shared"]
│   ├── bun.lock
│   ├── web/                    # Bun/Hono backend + poll loop + SQLite
│   │   ├── src/
│   │   │   └── db/schema.sql   # moved from root schema/
│   │   └── Taskfile.yml
│   ├── frontend/               # Vite + React SPA
│   │   └── Taskfile.yml
│   └── shared/                 # Shared TypeScript types
│       ├── src/
│       │   └── index.ts
│       └── package.json
├── infra/                      # All deployment and compose files
│   ├── docker-compose.yml
│   ├── docker-compose.build.yml
│   ├── docker-compose.debug.yml
│   ├── docker-compose.dev.yml
│   ├── docker-compose.probe.yml
│   └── Taskfile.yml
├── tools/                      # Dev/debug utilities
│   ├── capture/
│   └── smctl-test/
├── postman/                    # API collections + OpenAPI specs (merged from postman/ + .postman/)
├── docs/
├── Taskfile.yml                # Root — includes all sub-Taskfiles
├── .env.example
├── .gitignore
├── CLAUDE.md
└── README.md
```

## Files Moved

| From | To | Reason |
|---|---|---|
| `schema/schema.sql` | `ts/web/src/db/schema.sql` | `web` owns the DB schema |
| `docker-compose*.yml` (5 files) | `infra/` | Consolidate all infra |
| `deploy.sh` | `infra/Taskfile.yml` task | Replaced by Taskfile |
| `remote-load.sh` | `infra/Taskfile.yml` task | Replaced by Taskfile |
| `scripts/validate-fatrace.sh` | `tools/` | Dev utility, not a deployment script |
| `.postman/` | `postman/` | Merge into single postman dir |

## Task Runner: Taskfile

Taskfile replaces all bash scripts. Sub-Taskfiles per service are included at the root with namespaces.

### Root `Taskfile.yml`

```yaml
version: '3'

includes:
  probe: ./probe/Taskfile.yml
  web:   ./ts/web/Taskfile.yml
  front: ./ts/frontend/Taskfile.yml
  infra: ./infra/Taskfile.yml

tasks:
  build:
    desc: Build all services
    deps: [probe:build, web:build, front:build]

  test:
    desc: Test all services
    deps: [probe:test, web:test, front:test]

  dev:
    desc: Start full local stack
    deps: [infra:dev]
```

### Per-service Taskfiles

Each service defines its own `build`, `test`, and `dev` tasks. The `infra/Taskfile.yml` owns all Docker Compose and deployment tasks, replacing `deploy.sh` and `remote-load.sh`. Exact task names and commands are determined during implementation.

## Bun Workspace

The workspace root is `ts/`. A single `bun install` at `ts/` installs and symlinks all three packages. The existing `bun.lock` files inside `web/` and `frontend/` are deleted — replaced by a single `ts/bun.lock` that covers the entire workspace.

### `ts/package.json`

```json
{
  "name": "spinwatch-workspace",
  "private": true,
  "workspaces": ["web", "frontend", "shared"]
}
```

### `ts/shared/package.json`

```json
{
  "name": "@spinwatch/shared",
  "private": true,
  "main": "./src/index.ts"
}
```

`web` and `frontend` declare `"@spinwatch/shared": "workspace:*"` as a dependency and import shared types as:

```ts
import type { DriveState } from "@spinwatch/shared"
```

`probe` (Go) is unaffected — it has its own `go.mod` and does not participate in the Bun workspace.

## What Does Not Change

- `probe/` internal structure — all Go source, `go.mod`, `go.sum`, `Dockerfile`, and `cmd/` are untouched
- `ts/web/` and `ts/frontend/` internal structure — only their location changes
- Docker image contents and build behaviour — Dockerfiles are updated to reflect new paths but build logic is unchanged
- `tools/` internal structure

## Out of Scope

- Changes to probe's Go internals
- Turborepo or any additional build tooling beyond Taskfile + Bun workspaces
- CI/CD pipeline changes (those follow from this restructure but are a separate task)
