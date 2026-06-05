# Wake Attribution: Robust & Flexible — Design

**Status:** proposed (now-scope) · rules engine **deferred to future state** ·
**Milestone:** [Data Correctness](https://github.com/justo/spinwatch/milestone/2)

## Problem

Wake attribution — explaining *which process or container caused a sleeping drive to
spin up* — is one of SpinWatch's most important features. Today it is a single rigid
pass with no room to grow:

- `ts/web/src/poller/attribution.ts` (`buildAttributions`) groups probe events by
  `(process, container_id, container_name)`, aggregates write counts and timestamps,
  and assigns confidence purely from *timing* — `≤2s = high`, else within window =
  `medium`, post-wake = `low`. The `2s` and window thresholds are hardcoded
  (`attribution.ts:25-28`).
- Probe events carry only `process` (from `/proc/<pid>/comm`, kernel-truncated to 15
  chars), `pid`, Docker-only `container_id`/`container_name`, `path`, and `at`
  (`probe/internal/events/buffer.go`). A standing TODO at
  `probe/internal/events/attribution/attribution.go:18-22` already lists richer
  candidate fields.
- There are **no rules, overrides, aliases, or enrichment** anywhere.

Two real-world edge cases motivate this work:

1. **Enrichment fallback** *(now)*. The captured process name is too generic to be
   useful (`python`, `sh`, a truncated `comm`); the system should pull additional data
   (command line, parent process, ZFS dataset, user) to produce a better attribution.
   This is solvable today, in code, with no rules.
2. **Override / redirect** *(future)*. A process triggers the wake but should always be
   attributed to something else — e.g. a generic helper (`rclone`, `sh`) doing work on
   behalf of app X — plus the ability to ignore/suppress known-noisy processes. This
   needs a rules engine, and is deliberately **deferred** (see *Future state* below).

### Scope decision: signal quality now, rules later

We have **no base rules today and no demonstrated need for user overrides**. The right
rules can only be authored *after* the richer signals make bad attributions visible — so
shipping a default ruleset now means guessing with no data, and shipping overrides means
building a CRUD UI for a problem nobody has hit yet. There is a great deal we can do to
make attribution *better* before adding that machinery: richer probe signals,
path→dataset mapping, code-based enrichment, multi-signal confidence, and provenance.

This document therefore splits the work into two phases:

- **Now (Milestone 2)** — everything below up to *Future state*. All of it is rule-free.
- **Future state (deferred)** — the layered rules engine (YAML defaults + SQLite
  overrides), the Settings UI for editing rules, and the two rule-coupled hooks
  (`boost` scoring input, `applied_rule_id` provenance). Captured here so the design is
  preserved, but **not** part of Milestone 2.

## Architecture decision: minimal probe, brains in `web`

The work splits into two fundamentally different kinds:

- **Raw signal capture** *must* live in the probe — not for capability reasons but for
  *timing*. The accessing process frequently exits within milliseconds; by the time
  `web` polls (default 30s later) and asks the probe for the event window,
  `/proc/<pid>/cmdline`, the parent process, and the UID are already gone. Only the
  probe, sitting on the live fanotify event with `pid:host`, can capture them.
- **Attribution intelligence** (grouping, enrichment policy, confidence scoring,
  path→dataset mapping) needs no privilege and lives entirely in `web`.

Therefore the probe stays a minimal privileged **sensor**: it captures a few extra
`/proc` fields per event and otherwise does no policy. This minimizes the privileged
container's attack surface (aligns with #15) and lets ~80% of this feature iterate in
TypeScript with `bun test`, with no redeploy of the privileged image.

---

# Now (Milestone 2)

## Pipeline (all web-side)

`buildAttributions()` is refactored into an ordered pipeline of pure, individually
testable stages under a new `ts/web/src/poller/attribution/` directory.
`buildAttributions` keeps its current signature (`attribution.ts:36`) — so
`fetchAttributions` in `loop.ts` is untouched — and becomes a thin wrapper that assembles
the default stage list and runs it.

```
ProbeEvent[]  (richer fields from probe)
 1. normalize     → trim comm, coalesce null container fields, compute unix ts once,
                    map path → ZFS dataset (longest-prefix match vs probe mount table)
 2. enrich        → ordered Enricher[]; each fires on a predicate (e.g. "process name
                    is generic") and fills identity from command_line / parent_process /
                    container, tagging enrichment_source
 3. group         → group by RESOLVED identity (post-enrichment); keep raw_process_name
 4. score         → multi-signal confidence (timing + write_count + dataset match);
                    thresholds from config; same 4 labels
 5. selectPrimary → mark one group is_primary
```

The pipeline is deliberately **extensible**: a future `applyRules` stage slots in
between `enrich` and `group` without reworking the driver (see *Future state*).

**Files (new):**

| File | Purpose |
|---|---|
| `attribution/pipeline.ts` | stage types + `runPipeline` driver |
| `attribution/enrichers.ts` | enricher registry (generic-name detector, dataset fallback) |
| `attribution/score.ts` | multi-signal scoring; houses `attributionConfidence`, re-exported |
| `attribution/index.ts` | exports `buildAttributions` (unchanged signature) |

`Enricher` is a name-keyed registry — adding behavior is a new registry entry plus a
test, with no edits to the `runPipeline` driver.

## Probe sensor fields

Add best-effort fields to `events.Event` (`buffer.go`) and `ProcessAttribution`
(`attribution.go`), captured at fanotify event time in `Attribute(pid)`, zero-valued on
failure. **No host commands** — all `/proc` reads, keeping the privileged exec footprint
flat (#15). A small per-PID cache keeps continuous capture cheap.

| Field | Source | Why it helps |
|---|---|---|
| `command_line` | `/proc/<pid>/cmdline` | `python worker.py` vs `python -m http.server` |
| `parent_pid` + `parent_process` | `/proc/<pid>/stat` field 4 → `/proc/<ppid>/comm` | generic `sh`/`node` child → attribute to parent service |
| `user_id` | `/proc/<pid>/status` `Uid:` | per-user/service separation |
| `cgroup_path` + `runtime` | raw `/proc/<pid>/cgroup` (already read for Docker) | extends beyond Docker (podman/containerd/systemd) |

**Path→dataset mapping stays in `web`.** The probe already gathers `mountpoint → dataset`
via `zfs mount -j` in `pool.go` (`pool.go:83-92`) but discards all but the mountpoints.
It exposes that table on `GET /health`; `web` does the longest-prefix match in stage 1.
The table refresh ties into #24's event-driven mount detection so dataset attribution
stays correct after pool/mount changes.

Every new field is added to **both** `probe/openapi.yaml` (the `Event` schema) and the
TypeScript `ProbeEvent` type (`probe-client.ts`) in the same change, all optional
(`omitempty`) so old-probe/new-web and new-probe/old-web both work. Field parity is a
concern for #26.

## Code-based enrichers (the enrichment-fallback edge case)

Enrichment is solved **in code**, not as data-driven rules. A small set of hardcoded
`Enricher`s in `enrichers.ts` run in stage 2, each firing on a predicate and backfilling
identity from the richer probe signals, tagging `enrichment_source`:

- **Generic-name detector** — when `comm` is in a known-generic set (`python`, `sh`,
  `node`, `bash`, …) or looks kernel-truncated, prefer a better identity from
  `command_line` (e.g. the script/module name) or `parent_process`.
- **Container fallback** — when no usable process identity exists but a
  `container_name` is present, attribute to the container.
- **Dataset fallback** — when nothing better is available, surface the resolved ZFS
  `dataset` as context.

These are ordered, pure functions with unit tests. They cover edge case 2 entirely
without any YAML, SQLite, or user configuration. If real-world data later shows we need
*per-deployment* enrichment choices, that becomes a rule (future state) — but the
common cases are deployment-agnostic and belong in code.

## Confidence model (rule-free, multi-signal)

Keep the four labels (`high`/`medium`/`low`/`unknown`) and the `CHECK` constraint, but
derive them from a multi-signal score rather than timing alone:

- Make thresholds config-driven: new `config` key `attribution_high_threshold_seconds`
  (default `2`, replacing the hardcoded `2` at `attribution.ts:26`);
  `attribution_window_seconds` still bounds `medium`. The poll loop already reads config
  each tick, so pass these into `buildAttributions` like `windowSeconds` is today.
- Composite score combines timing proximity, `write_count`, and dataset match (event
  dataset vs the woken drive's pool/dataset). A post-wake write (`delta < 0`) still caps
  at `low` (post-spinup responder). *(A rule `boost` input is a future-state addition.)*
- **Backward compatibility:** with default thresholds and timing-only weighting, the
  mapping must reproduce today's `attributionConfidence` output so historical data stays
  comparable. A golden test pins this.

## Database changes

New migrations only (never edit `schema.sql`; guard with the framework's
`hasColumn`/`IF NOT EXISTS`/`INSERT OR IGNORE`). Add to `wake_attributions`, all
nullable so old rows and call sites are unaffected:

- `raw_process_name TEXT` — `comm` as captured, before any enrichment.
- `enrichment_source TEXT` — e.g. `parent_process`, `command_line`, `dataset`.
- `dataset TEXT` — resolved ZFS dataset (complements existing `pool`).
- `score REAL` — raw composite score behind the label.
- `is_primary INTEGER NOT NULL DEFAULT 0` — from `selectPrimary`.

Plus the new config key `attribution_high_threshold_seconds`. Update the
`WakeAttribution` type and `insertWake` (`db/index.ts`) and the REST/SSE payloads to
carry them. *(The `applied_rule_id` column and the `attribution_rules` table land with
the future-state rules engine.)*

## Backward compatibility & data correctness

- **New rows only.** Raw events are never persisted, so historical wakes cannot be
  re-attributed and won't be; old `wake_attributions` rows keep NULL provenance and
  `is_primary=0`. This is the honest behavior given no raw-event store.
- **#23 (per-vdev wakes):** attribution is per `wake_event`; the pipeline is agnostic to
  whether the event is keyed per-drive or per-vdev — it consumes events plus a
  `pool`/dataset plus `wakeAt`. Sequence the `wake_attributions` column migrations to
  not collide with #23's reshaping of `insertWake`/`wake_event`.
- **#24 (mount detection):** the dataset mapping must read from the live mount source
  #24 establishes, not a boot-time snapshot.
- **#30 (live audit):** the new provenance columns are what the audit needs to flag
  insane attributions (e.g. `confidence=high` with `write_count=1` and no dataset match).

## Testing

All web-side tests are in-memory and fast (folds in #4):

- **Per-stage units:** normalize (null coalescing, dataset fallback), enrichers
  (generic-name detector fires; specific names pass through; container/dataset fallback).
- **Edge case 2 (enrichment fallback):** captured `comm` is `python`/`sh`/truncated →
  identity comes from `command_line`/`parent_process`/`container_name`, with
  `enrichment_source` set.
- **Confidence:** thresholds respected; composite combinations; golden test reproducing
  legacy `attributionConfidence`.
- **Probe-side (Go):** `Attribute()` populates new fields from synthetic `/proc`
  fixtures; openapi/struct/TS field parity (#26).
- **Integration:** `loop.ts → fetchAttributions → buildAttributions → insertWake`
  round-trip persists the new columns; SSE carries resolved identity + provenance.

## Issue breakdown (epic + sub-issues, Milestone 2)

**Epic — Robust & flexible wake attribution** (`type:feat`, `area:web`+`area:probe`, P1)

| Sub | Title | Labels | Pri | Depends on |
|---|---|---|---|---|
| 1 | Refactor `buildAttributions` into a staged pipeline (no behavior change; golden test) | area:web, type:chore | P1 | — |
| 2 | Probe sensor fields + expose mount table on `/health` | area:probe, type:feat | P1 | — (parallel w/ 1); coord #24, #26, #15 |
| 3 | Code-based enrichers (generic-name backfill) | area:web, type:feat | P1 | 1, 2 |
| 4 | Multi-signal configurable confidence (rule-free) | area:web, type:feat | P2 | 1 |
| 5 | Attribution provenance schema + persistence | area:web, type:feat | P2 | 1; coord #23, #30 |
| 6 | Attribution test suite (supersedes #4) | area:web, type:test | P1 | 1 (grows w/ 2-5) |

**Parallelization:** Sub-1 (web) and Sub-2 (probe) start together; after Sub-1 lands,
Sub-3/4/5 run concurrently; Sub-6 starts with Sub-1.

---

# Future state (deferred — not in Milestone 2)

Everything below is intentionally **out of current scope**. It is preserved so the
extensible pipeline above has a clear target, but it should not be built until the
now-work is live and we have real attribution data showing *which* generic processes
need redirecting and *whether* per-deployment overrides are actually wanted.

**Why deferred:** authoring a default ruleset now is guessing without data; a user
override UI is a CRUD surface for a customization nobody has requested. Richer signals +
enrichment + provenance will surface the bad attributions first — then we author rules
against evidence.

## Rules engine (layered: YAML defaults + SQLite overrides)

Adds an `applyRules` stage to the pipeline (between `enrich` and `group`) plus a
`RuleAction` name-keyed registry and an `attribution/rules.ts` module (rule model, merge,
matcher, actions).

**Defaults** ship as `ts/web/data/attribution-rules.yaml`, compiled to a typed module by
a `build-rules.ts` step — mirroring the existing `ts/hdddb` pattern
(`data/hdddb.yaml` → `scripts/build.ts` → `data/generated/hdddb.ts`), including
build-time validation (reject unknown action types and invalid regexes, as
`build.ts:validateEntry` does). This keeps the runtime free of a YAML parser.

Rule shape:

```yaml
- id: redirect-rclone-to-sonarr     # stable id, used for provenance + override targeting
  description: "rclone mounts are driven by the *arr apps"
  priority: 100                      # higher wins among matching rules
  match:                             # ALL conditions must hold (AND); exact or /regex/
    process: "rclone"
    dataset: "tank/media"            # optional; container/user/parent/path also allowed
  action:
    type: rewrite                    # rewrite | suppress | enrich | boost
    process: "sonarr"
```

Actions:

- `rewrite` / `alias` — replace resolved identity with a canonical one (the redirect
  edge case, including helper → app X).
- `suppress` — drop matching events before grouping (ignore rules).
- `enrich` — fill identity from a named source (`parent_process`, `command_line`,
  `container_name`), making *per-deployment* enrichment declarative (the common cases
  are already handled in code by the now-phase enrichers).
- `boost` — adjust confidence (a known-good match should always be `high`); feeds the
  composite score as an additional signal.

**Overrides** live in a new SQLite table (migration in `migrations.ts`):

```sql
CREATE TABLE attribution_rules (
  id          INTEGER PRIMARY KEY,
  rule_id     TEXT,                 -- NULL = new rule; set = override/disable a default by id
  enabled     INTEGER NOT NULL DEFAULT 1,
  priority    INTEGER NOT NULL DEFAULT 0,
  match_json  TEXT NOT NULL,
  action_json TEXT NOT NULL,
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
```

**Merge & precedence:** start from `DEFAULT_RULES`; a user row whose `rule_id` matches a
default *overrides* it (or, with `enabled=0`, *disables* it); rows with `rule_id IS NULL`
are *additive*; sort the merged set by `priority` desc then id; first match per event
wins (same "first match wins" convention as `hdddb.yaml`).

## Rule-coupled hooks

These land with the rules engine, not before:

- **`boost` scoring input** — the score stage gains a rule-boost signal on top of the
  rule-free timing/write_count/dataset signals shipped in the now-phase.
- **`applied_rule_id TEXT` provenance column** on `wake_attributions` — which rule fired
  (NULL if none); powers "explain this" and lets #30's audit flag an `applied_rule_id`
  pointing at a deleted rule.

## Settings UI for attribution rules

Depends on the rules engine and the Settings UI framework (#36). An "Attribution Rules"
panel — merged list with default / overridden / custom badges, enable/disable toggles for
defaults, an add/edit form for custom rules, and an optional dry-run against the most
recent wake. Backed by new REST in `api.ts`: `GET/POST/PATCH/DELETE /attribution-rules`.

## Future-state testing

When the rules engine is built, extend the suite with: rule matcher (regex vs exact,
AND of conditions), each action (rewrite, suppress drops the group, enrich-from-parent,
boost), rule merge/precedence (default-only; override replaces; `enabled=0` disables;
additive custom rule; priority / first-match-wins; deleted-rule provenance), and edge
case 1 (override/redirect — `rclone`/`sh` rewritten to app X; suppress removes a noisy
process entirely).
