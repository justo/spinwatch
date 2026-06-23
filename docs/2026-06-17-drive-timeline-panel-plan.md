# DriveTimelinePanel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a pluggable, group-synced, zoomable/pannable DOM/SVG drive-timeline panel that replaces the temporary `drivestate/` components.

**Architecture:** Tracks are pure painters `(data, scale) → SVG/DOM`; the panel owns the shared window, gestures, crosshair, virtualization, and the single translateable scroll layer. Committed window + hover live in a Zustand slice keyed by group; in-flight drag is handled imperatively (transform-during-drag, commit on release). See the design spec: `docs/2026-06-17-drive-timeline-panel-design.md`.

**Tech Stack:** React 18, TypeScript (strict), Zustand, Vite, Vitest. No new runtime dependencies.

## Global Constraints

- **Power model:** **registry-driven and extensible** — `TimelinePowerState = string` (a key into the `POWER_STATES` registry in `ts/shared/src/index.ts`), superseding the old fixed 4-state `PowerState`. The registry seeds the states we can distinguish today (`active`, `idle`, `standby`, `sleep`, `unknown`); as the probe resolves finer levels, add a registry entry + a palette color — nothing in bands/lanes/tracks/stats changes, because they treat a state as an opaque key resolved through the registry. Never hardcode the set of states or branch on specific keys outside the registry (the sole exception: `unknown` as the uncovered/no-data fallback).
- **Time unit:** the timeline operates in **epoch milliseconds**. The API serves **epoch seconds** (`recorded_at`, `started_at`, …); convert (`× 1000`) at the store boundary only. All `lib/` and component code assumes ms.
- **No fictional identifiers** in code, comments, tests, or fixtures: use `tank`, `pool2`, `/dev/sda`, `foobar`, etc. — never real pool/host/serial names.
- **Tests:** Vitest, co-located `*.test.ts(x)`. Run `cd ts/frontend && bun run vitest run`.
- **Commits:** one per completed step group; subject ≤ ~60 chars + at most one body paragraph; end with the `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>` trailer. Never commit automatically outside an approved execution flow.
- **Shared types** consumed by both web and frontend live in `ts/shared/src/index.ts`.
- All new timeline code lives under `ts/frontend/src/components/timeline/`. The old `components/drivestate/` stays untouched until Phase 5, then is deleted.

---

## Decisions flagged for confirmation (resolve before/at Phase 0)

1. **`rawToTimelineState` mapping** (Task 0.5) — maps raw modes to `POWER_STATES` keys. Proposed default: `ACTIVE→active`; `IDLE|IDLE_A|IDLE_B→idle`; `IDLE_C→standby`; `STANDBY|STANDBY_Y→standby`; `STANDBY_Z|SLEEP→sleep`; anything else/`UNKNOWN→unknown`. Caveat: the raw mode can't distinguish active-IO from spinning-idle (`ACTIVE` means "active or idle"); the activity/process tracks carry the real IO signal, so `active` here means "spun up." **Today only ~3 levels are reliably distinguishable in practice (active / standby / sleep; idle is rare); the registry + this map are the two places to extend as the probe resolves more.** Confirm or adjust the mapping.
2. **Coverage gaps → `unknown`.** Segments outside daemon coverage render as `unknown` (hatched), matching today's `applyCoverage`. Confirmed by existing behavior; no change expected.

---

## Phase 0 — Foundations (no UI)

Pure, unit-tested building blocks + store. Ends with a green test suite and zero UI.

### Task 0.0: Wire `@spinwatch/shared` into the frontend

The frontend depends on `@spinwatch/hdddb` but not `@spinwatch/shared` yet. It resolves workspace packages via bun symlinks (no tsconfig path alias needed — `hdddb` works that way), so this is a one-line dep + install.

**Files:**
- Modify: `ts/frontend/package.json` (dependencies)

- [ ] **Step 1: Add the workspace dependency**

In `ts/frontend/package.json` `dependencies`, alongside `"@spinwatch/hdddb": "workspace:*"`, add:

```json
"@spinwatch/shared": "workspace:*",
```

- [ ] **Step 2: Install + verify resolution**

Run: `cd ts && bun install` then `cd frontend && bun run tsc --noEmit -p . 2>&1 | head` — Expected: install links `@spinwatch/shared`; typecheck still passes (no new imports yet).

- [ ] **Step 3: Commit**

```bash
git add ts/frontend/package.json ts/bun.lock
git commit -m "Add @spinwatch/shared workspace dep to frontend (#13)"
```

### Task 0.1: Shared timeline types

**Files:**
- Modify: `ts/shared/src/index.ts` (append)
- Test: none (types only; exercised by later tasks)

**Interfaces:**
- Consumes: nothing.
- Produces: `TimelinePowerState`, `PowerStateDef`, `POWER_STATES`, `POWER_STATE_BY_KEY`, `UNKNOWN_STATE`, `TimelineSegment`, `TimelineWakeEvent`, `TimelineProcessEvent`.

- [ ] **Step 1: Append the types**

```ts
// ── DriveTimelinePanel (#13) — timeline-facing types, epoch ms ──

// Power states are registry-driven so the set can grow as the probe distinguishes
// finer levels — code treats a state as an opaque key, never a closed union.
export type TimelinePowerState = string   // a POWER_STATES key

export interface PowerStateDef {
  key: string            // stable identifier, e.g. 'active'
  label: string          // legend/UI text, e.g. 'ACTIVE'
  brief?: string         // tooltip detail, e.g. 'spun up · active I/O'
  order: number          // activity rank (higher = more active); drives pool aggregation + legend order
  asleep?: boolean       // counts toward the "asleep %" stat
}

// Seed set — what we can distinguish today. Add an entry (plus a palette colour
// in the frontend) to surface a new level; bands/lanes/tracks/stats need no change.
export const POWER_STATES: PowerStateDef[] = [
  { key: 'active',  label: 'ACTIVE',  brief: 'spun up · active I/O',        order: 4 },
  { key: 'idle',    label: 'IDLE',    brief: 'spinning · no I/O',           order: 3 },
  { key: 'standby', label: 'STANDBY', brief: 'heads parked · reduced power', order: 2, asleep: true },
  { key: 'sleep',   label: 'SLEEP',   brief: 'spun down',                   order: 1, asleep: true },
  { key: 'unknown', label: 'NO DATA', brief: 'monitoring agent offline',    order: 0 },
]

export const POWER_STATE_BY_KEY: Record<string, PowerStateDef> =
  Object.fromEntries(POWER_STATES.map((s) => [s.key, s]))

export const UNKNOWN_STATE = 'unknown'   // the uncovered / no-data fallback key

// One contiguous power-state run for a drive. endedAt null = ongoing (→ now).
export interface TimelineSegment {
  startedAt: number          // epoch ms
  endedAt: number | null     // epoch ms; null = still in this state
  state: TimelinePowerState
}

// A wake marker overlaid on the power track at a transition instant.
export interface TimelineWakeEvent {
  at: number                 // epoch ms
  waker: string
  confidence: 'high' | 'medium' | 'low'
}

// A continuous IO-attribution session (#84) as a process-track bar. Pool-grained.
export interface TimelineProcessEvent {
  id: number
  pool: string
  process: string
  containerName: string | null
  startedAt: number          // epoch ms
  endedAt: number | null     // epoch ms; null = live (open)
  activeSeconds: number
  readCount: number
  writeCount: number
  open: boolean
}
```

- [ ] **Step 2: Typecheck**

Run: `cd ts/frontend && bun run tsc --noEmit -p .`
Expected: PASS (no usages yet; just ensures the shared module compiles).

- [ ] **Step 3: Commit**

```bash
git add ts/shared/src/index.ts
git commit -m "Add timeline-facing shared types (#13)"
```

### Task 0.2: `lib/timeWindow.ts` — scale, presets, tick-step

**Files:**
- Create: `ts/frontend/src/components/timeline/lib/timeWindow.ts`
- Test: `ts/frontend/src/components/timeline/lib/timeWindow.test.ts`

**Interfaces:**
- Produces: `MIN/HOUR/DAY`, `TimeWindow`, `TimeScale`, `makeScale(window, width)`, `PRESETS`, `presetWindow(key, now, historyStart?)`, `chooseStep(span, target)`, `axisTicks(start, end, target?)`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest'
import { MIN, HOUR, DAY, makeScale, presetWindow, chooseStep, axisTicks } from './timeWindow'

describe('makeScale', () => {
  const scale = makeScale({ start: 0, end: 100 }, 200)
  it('maps time to pixels', () => {
    expect(scale.xOf(0)).toBe(0)
    expect(scale.xOf(50)).toBe(100)
    expect(scale.xOf(100)).toBe(200)
  })
  it('clamps out-of-window times', () => {
    expect(scale.xOf(-10)).toBe(0)
    expect(scale.xOf(200)).toBe(200)
  })
  it('inverts pixels to time', () => {
    expect(scale.timeAt(100)).toBe(50)
  })
})

describe('presetWindow', () => {
  it('builds a now-anchored window for a span preset', () => {
    expect(presetWindow('24h', 1_000 * DAY)).toEqual({ start: 1_000 * DAY - 24 * HOUR, end: 1_000 * DAY })
  })
  it('uses historyStart for fit', () => {
    expect(presetWindow('fit', 500, 100)).toEqual({ start: 100, end: 500 })
  })
  it('falls back to 24h for an unknown key', () => {
    const w = presetWindow('bogus', 24 * HOUR)
    expect(w.end - w.start).toBe(24 * HOUR)
  })
})

describe('chooseStep', () => {
  it('picks the smallest step >= ideal spacing', () => {
    expect(chooseStep(24 * HOUR, 6)).toBe(6 * HOUR)   // ideal 4h → 6h
    expect(chooseStep(HOUR, 6)).toBe(10 * MIN)        // ideal 10m → 10m
    expect(chooseStep(30 * DAY, 6)).toBe(7 * DAY)     // ideal 5d → 7d
  })
})

describe('axisTicks', () => {
  it('returns ticks spaced by the chosen step within the window', () => {
    const ticks = axisTicks(0, 24 * HOUR, 6)
    const step = chooseStep(24 * HOUR, 6)
    expect(ticks.length).toBeGreaterThan(0)
    for (const t of ticks) expect(t.t % step).toBe(0)
    expect(ticks.every(t => t.t >= 0 && t.t <= 24 * HOUR)).toBe(true)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/timeWindow.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
export const MIN = 60_000
export const HOUR = 3_600_000
export const DAY = 86_400_000

export interface TimeWindow { start: number; end: number }   // epoch ms

export interface TimeScale {
  width: number
  span: number
  xOf(t: number): number
  timeAt(px: number): number
}

export function makeScale(window: TimeWindow, width: number): TimeScale {
  const span = window.end - window.start
  return {
    width,
    span,
    xOf: (t) => {
      const x = ((t - window.start) / span) * width
      return x < 0 ? 0 : x > width ? width : x
    },
    timeAt: (px) => window.start + (px / width) * span,
  }
}

export interface Preset { key: string; label: string; span: number }  // span 0 = fit
export const PRESETS: Preset[] = [
  { key: 'fit', label: 'FIT', span: 0 },
  { key: '30d', label: '30D', span: 30 * DAY },
  { key: '7d',  label: '7D',  span: 7 * DAY },
  { key: '24h', label: '24H', span: 24 * HOUR },
  { key: '6h',  label: '6H',  span: 6 * HOUR },
  { key: '1h',  label: '1H',  span: HOUR },
]

export function presetWindow(key: string, now: number, historyStart?: number): TimeWindow {
  if (key === 'fit') return { start: historyStart ?? now - 30 * DAY, end: now }
  const p = PRESETS.find((x) => x.key === key) ?? PRESETS[3]
  return { start: now - p.span, end: now }
}

const TICK_STEPS = [
  MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN,
  HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR,
  DAY, 2 * DAY, 7 * DAY,
]

export function chooseStep(span: number, target = 6): number {
  const ideal = span / target
  for (const s of TICK_STEPS) if (s >= ideal) return s
  return TICK_STEPS[TICK_STEPS.length - 1]
}

export interface AxisTick { t: number; major: boolean }   // labels formatted by the component

export function axisTicks(start: number, end: number, target = 6): AxisTick[] {
  const step = chooseStep(end - start, target)
  const ticks: AxisTick[] = []
  let t = Math.ceil(start / step) * step
  for (; t <= end; t += step) ticks.push({ t, major: t % DAY === 0 })
  return ticks
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/timeWindow.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ts/frontend/src/components/timeline/lib/timeWindow.ts ts/frontend/src/components/timeline/lib/timeWindow.test.ts
git commit -m "Add timeline time-window scale + ticks (#13)"
```

### Task 0.3: `lib/bands.ts` — pixel-quantized power bands

**Files:**
- Create: `ts/frontend/src/components/timeline/lib/bands.ts`
- Test: `ts/frontend/src/components/timeline/lib/bands.test.ts`

**Interfaces:**
- Consumes: `TimelineSegment`, `TimelinePowerState` (shared), `TimeWindow` (Task 0.2).
- Produces: `Band` (`{ x: number; w: number; state: TimelinePowerState }`), `quantizeBands(segments, window, width, now): Band[]`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest'
import { quantizeBands } from './bands'
import type { TimelineSegment } from '@spinwatch/shared'

const seg = (startedAt: number, endedAt: number | null, state: TimelineSegment['state']): TimelineSegment =>
  ({ startedAt, endedAt, state })

describe('quantizeBands', () => {
  it('returns one unknown band when there are no segments', () => {
    expect(quantizeBands([], { start: 0, end: 100 }, 10, 100))
      .toEqual([{ x: 0, w: 10, state: 'unknown' }])
  })

  it('returns one full-width band for a single covering segment', () => {
    expect(quantizeBands([seg(0, 100, 'active')], { start: 0, end: 100 }, 10, 100))
      .toEqual([{ x: 0, w: 10, state: 'active' }])
  })

  it('splits into bands at a state boundary, bounded by width', () => {
    const out = quantizeBands(
      [seg(0, 50, 'active'), seg(50, 100, 'sleep')],
      { start: 0, end: 100 }, 10, 100,
    )
    expect(out).toEqual([
      { x: 0, w: 5, state: 'active' },
      { x: 5, w: 5, state: 'sleep' },
    ])
  })

  it('treats an ongoing segment (endedAt null) as ending at now', () => {
    const out = quantizeBands([seg(0, null, 'active')], { start: 0, end: 100 }, 10, 100)
    expect(out).toEqual([{ x: 0, w: 10, state: 'active' }])
  })

  it('never emits more bands than pixels of width', () => {
    const segs = Array.from({ length: 500 }, (_, i) =>
      seg(i * 2, i * 2 + 2, i % 2 ? 'active' : 'sleep'))
    const out = quantizeBands(segs, { start: 0, end: 1000 }, 50, 1000)
    expect(out.length).toBeLessThanOrEqual(50)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/bands.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
import type { TimelineSegment, TimelinePowerState } from '@spinwatch/shared'
import type { TimeWindow } from './timeWindow'

export interface Band { x: number; w: number; state: TimelinePowerState }

// Rasterize to integer pixel columns and run-length-encode, so the band count
// is bounded by width (not data density) — a busy disk costs the same as a quiet
// one. Sub-pixel segments are sampled at the column midpoint, which is invisible
// at that zoom anyway. Pure, so the quantization is unit-tested without a DOM.
export function quantizeBands(
  segments: TimelineSegment[],
  window: TimeWindow,
  width: number,
  now: number,
): Band[] {
  const w = Math.max(1, Math.floor(width))
  const { start, end } = window
  const span = end - start

  const stateAtCol = (c: number): TimelinePowerState => {
    const t = start + ((c + 0.5) / w) * span
    for (const s of segments) {
      const e = s.endedAt ?? now
      if (t >= s.startedAt && t < e) return s.state
    }
    return 'unknown'
  }

  const bands: Band[] = []
  let runStart = 0
  let runState = stateAtCol(0)
  for (let c = 1; c < w; c++) {
    const st = stateAtCol(c)
    if (st !== runState) {
      bands.push({ x: runStart, w: c - runStart, state: runState })
      runStart = c
      runState = st
    }
  }
  bands.push({ x: runStart, w: w - runStart, state: runState })
  return bands
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/bands.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ts/frontend/src/components/timeline/lib/bands.ts ts/frontend/src/components/timeline/lib/bands.test.ts
git commit -m "Add pixel-quantized timeline bands (#13)"
```

### Task 0.4: `lib/lanes.ts` — lane packing for overlapping bars

**Files:**
- Create: `ts/frontend/src/components/timeline/lib/lanes.ts`
- Test: `ts/frontend/src/components/timeline/lib/lanes.test.ts`

**Interfaces:**
- Produces: `Laneable` (`{ startedAt: number; endedAt: number | null }`), `packLanes<T extends Laneable>(items, now): { placed: { item: T; lane: number }[]; laneCount: number }`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest'
import { packLanes } from './lanes'

const it_ = (startedAt: number, endedAt: number | null) => ({ startedAt, endedAt })

describe('packLanes', () => {
  it('packs non-overlapping items into a single lane', () => {
    const { placed, laneCount } = packLanes([it_(0, 10), it_(20, 30)], 100)
    expect(laneCount).toBe(1)
    expect(placed.map(p => p.lane)).toEqual([0, 0])
  })
  it('stacks overlapping items into separate lanes', () => {
    const { placed, laneCount } = packLanes([it_(0, 30), it_(10, 40)], 100)
    expect(laneCount).toBe(2)
    expect(placed.map(p => p.lane)).toEqual([0, 1])
  })
  it('treats endedAt null as ending at now', () => {
    const { laneCount } = packLanes([it_(0, null), it_(10, 20)], 100)
    expect(laneCount).toBe(2)   // first runs to now=100, so they overlap
  })
  it('reuses a freed lane after an item ends', () => {
    const { laneCount } = packLanes([it_(0, 10), it_(10, 20), it_(0, 5)], 100)
    expect(laneCount).toBe(2)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/lanes.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
export interface Laneable { startedAt: number; endedAt: number | null }

// Greedy earliest-start lane packing: each item takes the first lane whose last
// bar has already ended. Pure, so packing is tested independently of rendering.
export function packLanes<T extends Laneable>(
  items: T[],
  now: number,
): { placed: { item: T; lane: number }[]; laneCount: number } {
  const ordered = [...items].sort((a, b) => a.startedAt - b.startedAt)
  const laneEnds: number[] = []
  const placed = ordered.map((item) => {
    const end = item.endedAt ?? now
    let lane = laneEnds.findIndex((e) => e <= item.startedAt)
    if (lane === -1) { lane = laneEnds.length; laneEnds.push(end) }
    else laneEnds[lane] = end
    return { item, lane }
  })
  return { placed, laneCount: Math.max(1, laneEnds.length) }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/lanes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ts/frontend/src/components/timeline/lib/lanes.ts ts/frontend/src/components/timeline/lib/lanes.test.ts
git commit -m "Add timeline lane packing (#13)"
```

### Task 0.5: `lib/segments.ts` — raw→state mapping + segment builder

**Files:**
- Create: `ts/frontend/src/components/timeline/lib/segments.ts`
- Test: `ts/frontend/src/components/timeline/lib/segments.test.ts`

**Interfaces:**
- Consumes: `DiskState`, `Coverage` (`../../../api`), `TimelineSegment`, `TimelinePowerState` (shared).
- Produces: `rawToTimelineState(raw: string): TimelinePowerState`, `buildSegments(states: DiskState[], coverage: Coverage[], now: number): TimelineSegment[]` (output in **ms**; inputs in **seconds**).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest'
import { rawToTimelineState, buildSegments } from './segments'
import type { DiskState, Coverage } from '../../../api'

const st = (recorded_at: number, raw_state: string): DiskState =>
  ({ id: 0, disk_id: 1, raw_state, tier: 'spinning', recorded_at })
const cov = (started_at: number, effective_end: number): Coverage =>
  ({ id: 0, started_at, last_seen_at: effective_end, ended_at: effective_end, effective_end })

describe('rawToTimelineState', () => {
  it('maps raw power modes to the 5-state model', () => {
    expect(rawToTimelineState('ACTIVE')).toBe('active')
    expect(rawToTimelineState('IDLE_B')).toBe('idle')
    expect(rawToTimelineState('IDLE_C')).toBe('standby')
    expect(rawToTimelineState('STANDBY_Z')).toBe('sleep')
    expect(rawToTimelineState('SLEEP')).toBe('sleep')
    expect(rawToTimelineState('WHATEVER')).toBe('unknown')
  })
})

describe('buildSegments', () => {
  it('returns empty for no states', () => {
    expect(buildSegments([], [], 100_000)).toEqual([])
  })
  it('spans each state to the next, in ms, leaving the last ongoing', () => {
    // states at t=0s and t=50s; now=100s
    const out = buildSegments([st(0, 'ACTIVE'), st(50, 'STANDBY_Z')], [cov(0, 100)], 100_000)
    expect(out).toEqual([
      { startedAt: 0, endedAt: 50_000, state: 'active' },
      { startedAt: 50_000, endedAt: null, state: 'sleep' },
    ])
  })
  it('inserts an unknown segment over an uncovered gap', () => {
    // one state at t=0s; coverage only [0,40s]; now=100s → [40s,100s] is unknown
    const out = buildSegments([st(0, 'ACTIVE')], [cov(0, 40)], 100_000)
    expect(out).toEqual([
      { startedAt: 0, endedAt: 40_000, state: 'active' },
      { startedAt: 40_000, endedAt: null, state: 'unknown' },
    ])
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/segments.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

```ts
import type { DiskState, Coverage } from '../../../api'
import { UNKNOWN_STATE } from '@spinwatch/shared'
import type { TimelineSegment, TimelinePowerState } from '@spinwatch/shared'

// Values MUST be POWER_STATES keys. Extend this map (and the registry) as the
// probe resolves finer levels — no other code changes.
const RAW_MAP: Record<string, TimelinePowerState> = {
  ACTIVE: 'active',
  IDLE: 'idle', IDLE_A: 'idle', IDLE_B: 'idle',
  IDLE_C: 'standby', STANDBY: 'standby', STANDBY_Y: 'standby',
  STANDBY_Z: 'sleep', SLEEP: 'sleep',
}

export function rawToTimelineState(raw: string): TimelinePowerState {
  return RAW_MAP[raw] ?? UNKNOWN_STATE
}

// Build contiguous ms segments from second-resolution disk states, then carve
// out daemon-coverage gaps as `unknown` (we have no evidence during downtime).
// `now` is epoch ms. States/coverage timestamps are epoch seconds.
export function buildSegments(states: DiskState[], coverage: Coverage[], now: number): TimelineSegment[] {
  if (states.length === 0) return []
  const ordered = [...states].sort((a, b) => a.recorded_at - b.recorded_at)
  const raw: TimelineSegment[] = ordered.map((s, i) => ({
    startedAt: s.recorded_at * 1000,
    endedAt: i + 1 < ordered.length ? ordered[i + 1].recorded_at * 1000 : null,
    state: rawToTimelineState(s.raw_state),
  }))

  if (coverage.length === 0) return raw

  // Covered intervals in ms; anything in [first.start, now] not covered → unknown.
  const covered = [...coverage]
    .map((c) => ({ s: c.started_at * 1000, e: c.effective_end * 1000 }))
    .sort((a, b) => a.s - b.s)

  const out: TimelineSegment[] = []
  const clip = (seg: TimelineSegment) => {
    const segEnd = seg.endedAt ?? now
    let cursor = seg.startedAt
    for (const c of covered) {
      if (c.e <= cursor || c.s >= segEnd) continue
      if (c.s > cursor) out.push({ startedAt: cursor, endedAt: c.s, state: 'unknown' })
      const a = Math.max(cursor, c.s), b = Math.min(segEnd, c.e)
      out.push({ startedAt: a, endedAt: seg.endedAt === null && b === segEnd ? null : b, state: seg.state })
      cursor = b
    }
    if (cursor < segEnd) out.push({ startedAt: cursor, endedAt: seg.endedAt, state: 'unknown' })
  }
  raw.forEach(clip)
  return out
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ts/frontend && bun run vitest run src/components/timeline/lib/segments.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ts/frontend/src/components/timeline/lib/segments.ts ts/frontend/src/components/timeline/lib/segments.test.ts
git commit -m "Add timeline segment builder + raw-state mapping (#13)"
```

### Task 0.6: Store — group view state + per-drive history

**Files:**
- Modify: `ts/frontend/src/store/timelineSlice.ts`
- Modify: `ts/frontend/src/store/index.ts` (add selectors)
- Test: `ts/frontend/src/store/timelineSlice.test.ts` (extend)

**Interfaces:**
- Consumes: `buildSegments` (0.5), `TimelineSegment`/`TimelineWakeEvent`/`TimelineProcessEvent` (0.1), `api` (`getDiskStates`, `getCoverage`, `getActivity`).
- Produces on the slice: `views: Record<string, ViewState>`, `setView(group, patch)`, `history: Record<string, { segments; wakeEvents }>` (keyed by **serial**), `activityByPool: Record<string, TimelineProcessEvent[]>`, `loadHistory(diskId, serial, window)`. Selectors `selectView(group)`, `selectHistory(serial)`, `selectActivity(pool)`.
- `ViewState = { start: number; end: number; preset: string | null; hoverTime: number | null; hoverOrigin: { panel: string; track: string } | null }`.

- [ ] **Step 1: Write the failing test** (extend the existing describe block)

```ts
import { describe, it, expect, beforeEach } from 'vitest'
import { useStore } from './index'

describe('timeline view state', () => {
  beforeEach(() => useStore.setState({ views: {} }))

  it('creates and patches a group view', () => {
    useStore.getState().setView('dashboard', { start: 0, end: 100, preset: '24h' })
    expect(useStore.getState().views.dashboard).toMatchObject({ start: 0, end: 100, preset: '24h', hoverTime: null })
  })

  it('merges patches without dropping prior fields', () => {
    const s = useStore.getState()
    s.setView('dashboard', { start: 0, end: 100, preset: '24h' })
    s.setView('dashboard', { hoverTime: 42, hoverOrigin: { panel: 'sda', track: 'power' } })
    const v = useStore.getState().views.dashboard
    expect(v).toMatchObject({ start: 0, end: 100, preset: '24h', hoverTime: 42 })
    expect(v.hoverOrigin).toEqual({ panel: 'sda', track: 'power' })
  })

  it('keeps groups independent', () => {
    const s = useStore.getState()
    s.setView('dashboard', { start: 0, end: 100, preset: '24h' })
    s.setView('compare', { start: 0, end: 200, preset: '7d' })
    expect(useStore.getState().views.dashboard.end).toBe(100)
    expect(useStore.getState().views.compare.end).toBe(200)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ts/frontend && bun run vitest run src/store/timelineSlice.test.ts`
Expected: FAIL — `setView is not a function`.

- [ ] **Step 3: Extend the slice** (add to `TimelineSlice` type and `createTimelineSlice`)

```ts
import type { TimelineSegment, TimelineWakeEvent, TimelineProcessEvent } from '@spinwatch/shared'
import { buildSegments } from '../components/timeline/lib/segments'
import type { TimeWindow } from '../components/timeline/lib/timeWindow'

export interface ViewState {
  start: number
  end: number
  preset: string | null
  hoverTime: number | null
  hoverOrigin: { panel: string; track: string } | null
}

const EMPTY_VIEW: Omit<ViewState, 'start' | 'end'> = { preset: null, hoverTime: null, hoverOrigin: null }

// add to TimelineSlice type:
//   views: Record<string, ViewState>
//   setView: (group: string, patch: Partial<ViewState>) => void
//   history: Record<string, { segments: TimelineSegment[]; wakeEvents: TimelineWakeEvent[] }>
//   activityByPool: Record<string, TimelineProcessEvent[]>
//   loadDriveHistory: (diskId: number, serial: string, pool: string, window: TimeWindow) => Promise<void>

// add to the slice object:
views: {},
history: {},
activityByPool: {},
setView: (group, patch) =>
  set((s) => ({
    views: {
      ...s.views,
      [group]: { ...EMPTY_VIEW, start: 0, end: 0, ...s.views[group], ...patch },
    },
  })),
loadDriveHistory: async (diskId, serial, pool, window) => {
  const from = Math.floor(window.start / 1000)
  const to = Math.ceil(window.end / 1000)
  try {
    const [states, coverage, sessions] = await Promise.all([
      api.getDiskStates(diskId, { from, to }),
      api.getCoverage({ from, to }),
      api.getActivity({ pool, from, to }),
    ])
    const segments = buildSegments(states, coverage, window.end)
    set((s) => ({
      history: { ...s.history, [serial]: { segments, wakeEvents: [] } },
      activityByPool: { ...s.activityByPool, [pool]: sessions.map(toProcessEvent) },
    }))
  } catch {
    // feature off / unreachable — leave history empty rather than throw
  }
},
```

(Update `toProcessEvent` to return the shared `TimelineProcessEvent` shape: add `readCount`/`writeCount` from `s.read_count`/`s.write_count`. `wakeEvents` stays `[]` until a wake-mapping task in Phase 3.)

- [ ] **Step 4: Add selectors to `store/index.ts`**

```ts
import type { ViewState } from './timelineSlice'

export const selectView = (group: string) => (s: RootState): ViewState | undefined => s.views[group]
export const selectHistory = (serial: string) => (s: RootState) => s.history[serial]
export const selectActivity = (pool: string) => (s: RootState) => s.activityByPool[pool] ?? []
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd ts/frontend && bun run vitest run src/store/timelineSlice.test.ts`
Expected: PASS.

- [ ] **Step 6: Full suite + typecheck**

Run: `cd ts/frontend && bun run vitest run && bun run tsc --noEmit -p .`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add ts/frontend/src/store/timelineSlice.ts ts/frontend/src/store/index.ts ts/frontend/src/store/timelineSlice.test.ts
git commit -m "Add group view state + per-drive history to store (#12/#13)"
```

**Phase 0 checkpoint:** store + libs fully unit-tested, suite + typecheck green, no UI. Review before Phase 1.

---

## Phase 1 — Static panel (expand to step detail at checkpoint)

Render a single drive at a fixed preset window. No interaction yet.

- **Task 1.1** `tracks/powerStatePalette.ts` — a **registry-driven** colour/text/hatch map keyed by `POWER_STATES` key, ported from `panel-data.jsx`, with a graceful neutral fallback for any key lacking a colour (so a newly-added state renders, just unstyled, until a colour is chosen). Also `asleepPct`/`wakes` stats derive from the registry `asleep` flag and `order` — never hardcoded state keys. Test: every `POWER_STATES` key resolves to a colour or the documented fallback; stats use the flag.
- **Task 1.2** `tracks/TrackDefinition.ts` — the `TrackDefinition`, `TrackRenderProps`, `TimeScale` re-export. Types only.
- **Task 1.3** `tracks/PowerStateTrack.tsx` — consume `quantizeBands`, render `<div>` bands. Test: renders N band elements for a fixture.
- **Task 1.4** `tracks/TimeAxisTrack.tsx` — `axisTicks` + `useTimeFormat` labels. Test: tick count.
- **Task 1.5** `useResizeWidth.ts` — `ResizeObserver` → width (default width fallback for tests).
- **Task 1.6** `TimelinePanelHeader.tsx`, `TimelineToolbar.tsx`, `TimelineRangeStrip.tsx` — presentational, props-driven (ported from `panel.jsx`).
- **Task 1.7** `EmptyState.tsx` — treatment **A** (hatched NO-DATA band + axis).
- **Task 1.8** `tracks/registry.ts` — ordered `TIMELINE_TRACKS` (power, axis only this phase).
- **Task 1.9** `DriveTimelinePanel.tsx` — layout container: header, toolbar, range strip, scroll layer stacking visible tracks via the registry, empty-state branch. Fixed window from a `window` prop. Test: renders header + power track + axis for a fixture; renders EmptyState when history is empty.

**Checkpoint:** mount `DriveTimelinePanel` in `pages/Preview.tsx` (registry) and verify against the design via the screenshot-compare loop (`docs/DESIGN_WORKFLOW.md`).

## Phase 2 — Single-panel interaction

- **Task 2.1** `useTimeScale.ts` — `makeScale` from window + measured width (with overscan margin).
- **Task 2.2** `useWheelZoom.ts` — cursor-centered zoom → rAF-throttled `setView` commit; clamp to `[MIN_SPAN, MAX_SPAN]`. Test the pure zoom math (`zoomWindow(window, cursorT, factor, limits)`).
- **Task 2.3** `useDragPan.ts` — pointer-down/move/up; imperative `translateX` on the scroll-layer ref during drag; commit delta to `setView` on release; movement-threshold click/drag split. Test the pure `panWindow(window, dxPx, width)` math.
- **Task 2.4** `CrosshairOverlay.tsx` — subscribes `selectView(group).hoverTime` only; renders 1px line + label. Wire panel mousemove → rAF-coalesced `setView({ hoverTime, hoverOrigin })`.
- **Task 2.5** wire toolbar presets + range-strip "now ⇥" to `setView`/`presetWindow`.

**Checkpoint:** smooth zoom/pan/hover on one panel; profile a busy fixture.
**Status (2026-06-20): done.** All 5 tasks implemented + unit-tested; zoom/pan/hover
verified interactively in `/preview`. Two deviations carried forward — see
`docs/2026-06-20-drive-timeline-panel-phase2-handoff.md`:
- overscan rendering deferred (needs a track-contract split of render-extent vs
  semantic window — pairs with the live-edge-at-`now` change); `useTimeScale`/
  `overscanWindow` are delivered + tested but not yet wired into the panel.
- pan is not clamped at `now`, so dragging into the future shows honest no-data hatch.

## Phase 3 — Remaining tracks + hover model

- **Task 3.1** `tracks/ActivitySparklineTrack.tsx` — bars from `selectActivity(pool)` / sampled activity. Test placement math.
- **Task 3.2** `tracks/ProcessActivityTrack.tsx` (new, windowed) — `packLanes` bars, element-hover tooltip (bar-anchored), click → `emit`. Test lane render + tooltip open.
- **Task 3.3** `useTimelineHover.ts` — returns `{ time, isCursorHere, isCursorInPanel }` from `selectView`. Test the derivation from `hoverOrigin`.
- **Task 3.4** `useTimelineInteractions.ts` + context — `emit` plumbed to a page-level handler.
- **Task 3.5** discrete dim-on-process-hover on `PowerStateTrack` (secondary tracks suppress it via `isCursorHere`).
- **Task 3.6** wake-event mapping in the store (`wakeEvents` from `api.getEvents`) + wake markers on `PowerStateTrack`.

**Checkpoint:** all tracks render + interact on one panel; hover primary/secondary correct.
**Status (2026-06-21): done.** All 6 tasks implemented + unit-tested (172 tests
green, `tsc` clean, prod build clean). The panel was restructured into a label
gutter + a content-column gesture surface so track-element hover/click bubble and
coexist with pan/zoom (design §2.3); `useDragPan` now captures the pointer lazily
(only past the drag threshold) so element clicks survive. See
`docs/2026-06-21-drive-timeline-panel-phase3-handoff.md` for the full account,
including a registry-shadowing bug fixed this session (`registry.ts` shadowed an
untracked `registry.tsx`) and one carried-forward deviation (hoverOrigin still
hardcodes `track: 'power'` — cursor-Y→track mapping deferred to Phase 4).

## Phase 4 — Group sync + virtualization

- **Task 4.1** `TimelineGroupProvider.tsx` — per-group context holding the imperative `dragOffsetPx` ref, a registry of scroll-layer nodes, and the rAF loop that transforms all registered layers; commit-on-release writes `setView`.
- **Task 4.2** panels register their scroll layer with the provider; drag on any panel slides all grouped panels.
- **Task 4.3** `hoverOrigin` carries `{ panel, track }` so secondary panels suppress heavy effects.
- **Task 4.4** `usePanelVisible.ts` — `IntersectionObserver`; off-screen panels render a fixed-height placeholder.
- **Task 4.5** `GroupDemo`-style harness in `pages/Preview.tsx` with 2 panels.

**Checkpoint:** 2+ panels mirror zoom/scroll/hover; profile a 30-panel page against the §1 targets (hover ≈ free, pan compositor-only).
**Status (2026-06-22): done.** All 5 tasks implemented + unit-tested (187 tests
green, `tsc` clean, prod build clean — still 80 modules, panel stays dev-only until
Phase 5). Zoom/scroll/hover already mirrored cross-panel via the shared store view;
Phase 4 adds the imperative cross-panel **drag** path (`TimelineGroupProvider`),
removes the `hoverOrigin` `track:'power'` hardcode (cursor-Y→track via the pure
`pickTrackByOffset`), lands the first real `useTimelineHover` consumer (the
§2.2-sanctioned crosshair segment-highlight on `PowerStateTrack`), and virtualizes
the panel list (`usePanelVisible`). A 2-panel synced demo is at `/preview`
(`drive-timeline-group`). See
`docs/2026-06-22-drive-timeline-panel-phase4-handoff.md`. The 30-panel profiling
pass is the one checkpoint item left to do interactively (Phase 5 puts the panel on
a real multi-drive page, which is the natural place to profile it).

## Phase 5 — Migrate consumers + trash `drivestate/`

- **Task 5.1** port `pages/Dashboard.tsx` from `DriveStatePanel` to `DriveTimelinePanel` (group `"dashboard"`); reconcile `useDriveSeries` → `loadDriveHistory`.
- **Task 5.2** port `pages/Timeline.tsx` from `DriveTimelineCard`.
- **Task 5.3** delete `components/drivestate/` and any now-dead legacy (`components/StateTimeline.tsx`, `components/DriveCard.tsx` — confirm no importers first).
- **Task 5.4** remove the old 4-state `PowerState` shim if unused; full suite + typecheck + build green.

**Checkpoint:** both pages run on the new panel; old code gone; `bun run vitest run`, `tsc`, and `bun run build` all green.

## Phase 6 — Deferred / pluggability proof (optional, post-core)

- IO recording bar as the first net-new pluggable track (validates the contract end-to-end with no panel/store changes).
- Fetch-on-pan past `loadedStart` (`loadOlder` + skeleton overlay).
- Touch layout (pinch-zoom / swipe-pan, taller hit targets).

---

## Self-review notes

- **Spec coverage:** §1 perf locks → bands quantize (0.3), rAF/transform pan (2.3/4.1), virtualization (4.4), layer split (2.4/3.3). §2 contract → 1.2/1.8/1.9. §2.2 hover model → 0.6 (`hoverOrigin`) + 3.3. §2.3 interactions → 3.2/3.4. §3 store → 0.6. §4 replacement → Phase 5. §5 phasing → this structure.
- **Units:** every API timestamp is seconds; conversion is isolated to `loadDriveHistory` (0.6) and `buildSegments` (0.5). All other code is ms.
- **State flexibility:** the state set is data (`POWER_STATES` registry, Task 0.1) — `quantizeBands` (0.3), `packLanes` (0.4), the palette (1.1), and stats all treat a state as an opaque key. Adding a level = registry entry + palette colour; no logic changes. `unknown` is the only literal key, and only as the no-data fallback.
- **Type consistency:** `TimelineSegment`/`TimelineProcessEvent`/`ViewState`/`TimeWindow`/`TimeScale`/`Band` names are used identically across tasks; `@spinwatch/shared` is the import path for shared types (confirm the alias matches `ts/shared` package name during Task 0.1).
