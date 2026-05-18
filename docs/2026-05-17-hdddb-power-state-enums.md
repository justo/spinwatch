# HDDDB & Power State Enum Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the inline `specs.ts` drive database with a YAML-backed `drivedb.yaml`, define canonical `RawPowerState`/`DriveSpec` types in `ts/shared`, and add a `resolveVariant()` API for wattage lookups — without changing any external call sites.

**Architecture:** `ts/shared/src/index.ts` exports the canonical types; a build script reads `ts/web/src/drivedb.yaml` and emits `ts/web/src/drivedb.generated.ts`; `ts/web/src/specs.ts` compiles regexes at load time and exposes the same `matchSpec()`/`resolveTier()` signatures plus new `resolveVariant()`. `loop.ts` and existing tests are unaffected by signature.

**Tech Stack:** Bun, TypeScript (strict), `yaml` npm package, bun:test

---

## File Map

| Action | Path | Responsibility |
|---|---|---|
| Modify | `ts/shared/src/index.ts` | Canonical types: `RawPowerState`, `Tier`, `PowerMgmt`, `WattageSource`, `StateEntry`, `DriveVariant`, `DriveSpec`, `DiscoveredProfile` |
| Create | `ts/web/src/drivedb.yaml` | Human-editable drive database — source of truth |
| Create | `ts/web/scripts/build-drivedb.ts` | YAML → `drivedb.generated.ts` generator + validator |
| Create | `ts/web/src/drivedb.generated.ts` | Generated — never hand-edit |
| Modify | `ts/web/src/specs.ts` | `matchSpec()`, `resolveTier()`, `resolveVariant()` using generated DB |
| Modify | `ts/web/src/specs.test.ts` | Keep existing tests passing; add tests for `resolveVariant`, notes, wattage |
| Modify | `ts/web/package.json` | Add `yaml` dep and `@spinwatch/shared` workspace dep |
| Modify | `ts/web/Taskfile.yml` | Add `drivedb:build` task; run it before `build` and `test` |

---

## Task 1: Add canonical types to `ts/shared/src/index.ts`

**Files:**
- Modify: `ts/shared/src/index.ts`

These are pure TypeScript types — no runtime logic, no tests needed. The TypeScript compiler validates them when `ts/web` imports them.

- [ ] **Step 1: Write the types**

Replace the contents of `ts/shared/src/index.ts`:

```typescript
// Shared types between web and frontend.

// Raw power state strings as reported by smartctl (ATA CHECK POWER MODE, opcode 0xE5).
// 'ACTIVE OR IDLE' is normalised to 'ACTIVE' before any lookup — it does not appear here.
export type RawPowerState =
  | 'ACTIVE'
  | 'IDLE'
  | 'IDLE_A'
  | 'IDLE_B'
  | 'IDLE_C'
  | 'STANDBY'
  | 'STANDBY_Y'
  | 'STANDBY_Z'
  | 'SLEEP'
  | 'UNKNOWN'

// User-facing 3-tier power abstraction. Maps to physical reality:
//   spinning   = full RPM (ACTIVE / IDLE_A / IDLE_B)
//   low_power  = reduced RPM (IDLE_C — EPC drives only)
//   sleep      = spun down (any STANDBY / SLEEP variant)
export type Tier = 'spinning' | 'low_power' | 'sleep'

export type PowerMgmt = 'apm' | 'epc' | 'both' | 'unknown'

// Where wattage data for a DriveVariant came from.
export type WattageSource = 'datasheet' | 'measured' | 'review' | 'community'

// Per-state entry in a DriveSpec.states map.
export type StateEntry = {
  tier: Tier
  note?: string  // known quirks or caveats for this state on this drive
}

// Capacity/RPM variant of a drive family — carries optional wattage data.
export type DriveVariant = {
  match: string                                   // regex string; compiled case-insensitively
  rpm?: number
  source?: WattageSource
  wattage?: Partial<Record<RawPowerState, number>> // watts per state; null if unknown
}

// One entry in the HDDDB. Generic must be last in the array.
export type DriveSpec = {
  id: string            // stable kebab-case key (e.g. 'seagate-exos')
  name: string          // display name
  match: string         // regex string; compiled case-insensitively at runtime
  power_mgmt: PowerMgmt
  states: Partial<Record<RawPowerState, StateEntry>>
  notes?: string        // drive-level caveats (firmware bugs, APM interactions, etc.)
  variants?: DriveVariant[]
}

// Shape produced by runtime drive discovery (future probe feature).
// This is the community submission payload — not stored in the running HDDDB.
export type DiscoveredProfile = {
  model: string
  serial_prefix: string          // first 4 chars only (privacy)
  firmware: string
  power_mgmt_detected: PowerMgmt
  observed_states: RawPowerState[]
  smartctl_version: string
  submitted_at?: string          // ISO 8601; stamped when packaged for submission
}
```

- [ ] **Step 2: Verify shared package compiles**

```bash
cd ts/shared && bunx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add ts/shared/src/index.ts
git commit -m "feat(shared): add RawPowerState, DriveSpec, DiscoveredProfile types

Closes #14 (shared type half). Adds canonical power state enum and HDDDB
types to the shared package so both web and frontend consume the same definitions."
```

---

## Task 2: Add dependencies to `ts/web`

**Files:**
- Modify: `ts/web/package.json`

`@spinwatch/shared` is already in the Bun workspace (`ts/package.json` workspaces) but is not yet referenced by `ts/web`. `yaml` is needed by the build script.

- [ ] **Step 1: Add `@spinwatch/shared` to web's dependencies**

Edit `ts/web/package.json` — add the `dependencies` key:

```json
{
  "name": "@spinwatch/web",
  "module": "index.ts",
  "type": "module",
  "private": true,
  "dependencies": {
    "@spinwatch/shared": "workspace:*",
    "hono": "^4.12.15"
  },
  "devDependencies": {
    "@types/bun": "^1.3.13",
    "vitest": "^4.1.5",
    "yaml": "^2.7.1"
  },
  "peerDependencies": {
    "typescript": "^5"
  }
}
```

- [ ] **Step 2: Install**

Run from the workspace root `ts/`:

```bash
cd ts && bun install
```

Expected: lockfile updated, `@spinwatch/shared` resolves to workspace package, `yaml` installed.

- [ ] **Step 3: Verify import resolves**

```bash
cd ts/web && bunx tsc --noEmit
```

Expected: same as before (no new errors from the package change alone).

- [ ] **Step 4: Commit**

```bash
git add ts/web/package.json ts/bun.lock
git commit -m "chore(web): add @spinwatch/shared workspace dep and yaml dev dep"
```

---

## Task 3: Create `ts/web/src/drivedb.yaml`

**Files:**
- Create: `ts/web/src/drivedb.yaml`

This migrates all 5 existing specs from `specs.ts` into the new YAML format. Key differences from the old `DriveSpec`:
- `modelPattern: RegExp` → `match: string` (regex as a string; always compiled with `i` flag)
- `powerManagement` → `power_mgmt`
- `stateMap: Record<string, Tier>` → `states: Partial<Record<RawPowerState, StateEntry>>`
- `warnings: string[]` → `notes: string` (collapsed to prose)
- `'ACTIVE or IDLE'` entries removed — normalization happens before lookup in `resolveTier`

Generic must be last.

- [ ] **Step 1: Create the file**

```yaml
# ts/web/src/drivedb.yaml
# Human-editable drive database. Run `bun scripts/build-drivedb.ts` after editing.
# See docs/superpowers/specs/2026-05-17-hdddb-power-state-design.md for schema details.
# Entries are matched in order — first match wins. generic must be last.

- id: seagate-exos
  name: "Seagate Exos"
  match: "^ST\\d+N[MTE]"
  power_mgmt: epc
  states:
    ACTIVE:    { tier: spinning }
    IDLE_A:    { tier: spinning, note: "Full RPM, electronics dimmed (EPC 0x81). Transitions to/from IDLE_B accumulate Load_Cycle_Count — monitor with smartctl -A." }
    IDLE_B:    { tier: spinning, note: "Full RPM, heads on ramp (EPC 0x82)." }
    IDLE_C:    { tier: low_power }
    STANDBY_Y: { tier: sleep }
    STANDBY:   { tier: sleep }
    STANDBY_Z: { tier: sleep }
    SLEEP:     { tier: sleep }
  notes: >
    EPC only — APM not supported. hdparm -C returns 'unknown'; use
    smartctl -n standby for state checks. STANDBY_Y/Z distinction requires
    smartmontools >= 7.5.

- id: seagate-ironwolf
  name: "Seagate IronWolf / IronWolf Pro"
  match: "^ST\\d+VN"
  power_mgmt: epc
  states:
    ACTIVE:    { tier: spinning }
    IDLE_A:    { tier: spinning }
    IDLE_B:    { tier: spinning }
    IDLE_C:    { tier: low_power }
    STANDBY_Y: { tier: sleep }
    STANDBY:   { tier: sleep }
    STANDBY_Z: { tier: sleep }
    SLEEP:     { tier: sleep }
  notes: "EPC only (PowerChoice feature). STANDBY_Y/Z distinction requires smartmontools >= 7.5."

- id: hgst-deskstar-nas
  name: "HGST Deskstar NAS"
  match: "HGST\\s+HDN"
  power_mgmt: apm
  states:
    ACTIVE:  { tier: spinning }
    IDLE:
      tier: spinning
      note: "APM idle — heads may be parked by APM but spindle runs at full RPM. No low_power tier is reachable on this model."
    STANDBY: { tier: sleep }
    SLEEP:   { tier: sleep }
  notes: >
    APM-only drive (ACS-2). EPC sub-states do not apply.
    APM level set via hdparm -B or TrueNAS Storage → Disks APM setting.
  variants:
    - match: "HGST HDN724040ALE6[0-9]{2}"
      rpm: 7200
      source: datasheet
      wattage: { ACTIVE: 5.4, IDLE: 4.1, STANDBY: 0.7 }
    - match: "HGST HDN726060ALE6[0-9]{2}"
      rpm: 7200
      source: datasheet
      wattage: { ACTIVE: 6.2, IDLE: 4.8, STANDBY: 0.8 }

- id: wd-red-pro
  name: "WD Red Pro"
  match: "^WD\\d+(EFBX|FFBX)"
  power_mgmt: epc
  states:
    ACTIVE:    { tier: spinning }
    IDLE_A:    { tier: spinning }
    IDLE_B:    { tier: spinning }
    IDLE_C:    { tier: low_power }
    STANDBY_Y: { tier: sleep }
    STANDBY:   { tier: sleep }
    STANDBY_Z: { tier: sleep }
    SLEEP:     { tier: sleep }

- id: wd-gold
  name: "WD Gold / Ultrastar DC HC"
  match: "^(WD\\d+F[YB]YZ|WDC?\\s*HC)"
  power_mgmt: both
  states:
    ACTIVE:    { tier: spinning }
    IDLE:      { tier: spinning }
    IDLE_A:    { tier: spinning }
    IDLE_B:    { tier: spinning }
    IDLE_C:    { tier: low_power }
    STANDBY_Y: { tier: sleep }
    STANDBY:   { tier: sleep }
    STANDBY_Z: { tier: sleep }
    SLEEP:     { tier: sleep }

- id: generic
  name: "Generic / Unknown Drive"
  match: ".*"
  power_mgmt: unknown
  states:
    ACTIVE:    { tier: spinning }
    IDLE:      { tier: spinning }
    IDLE_A:    { tier: spinning }
    IDLE_B:    { tier: spinning }
    IDLE_C:    { tier: low_power }
    STANDBY_Y: { tier: sleep }
    STANDBY:   { tier: sleep }
    STANDBY_Z: { tier: sleep }
    SLEEP:     { tier: sleep }
  notes: "Fallback entry — no model-specific data. Tier mapping follows ATA spec defaults."
```

- [ ] **Step 2: Commit**

```bash
git add ts/web/src/drivedb.yaml
git commit -m "feat(web): add drivedb.yaml — YAML source for drive power state database

Migrates the 5 hand-maintained specs.ts entries to the new YAML schema.
HGST entry includes variant wattage data as a worked example."
```

---

## Task 4: Write and run the build script

**Files:**
- Create: `ts/web/scripts/build-drivedb.ts`
- Create: `ts/web/src/drivedb.generated.ts` (output)

The build script reads `src/drivedb.yaml`, validates entries, and emits a TypeScript file that exports the `DRIVE_DB` array. It uses locally-defined types (not `@spinwatch/shared`) to stay self-contained.

- [ ] **Step 1: Create `ts/web/scripts/build-drivedb.ts`**

```typescript
// Reads src/drivedb.yaml and emits src/drivedb.generated.ts.
// Run: bun scripts/build-drivedb.ts  (from ts/web/)

import { readFileSync, writeFileSync } from 'fs'
import { resolve } from 'path'
import { parse } from 'yaml'

const ROOT      = resolve(import.meta.dir, '..')
const YAML_PATH = resolve(ROOT, 'src/drivedb.yaml')
const OUT_PATH  = resolve(ROOT, 'src/drivedb.generated.ts')

const VALID_TIERS   = new Set(['spinning', 'low_power', 'sleep'])
const VALID_PMGMT   = new Set(['apm', 'epc', 'both', 'unknown'])
const VALID_SOURCES = new Set(['datasheet', 'measured', 'review', 'community'])
const VALID_STATES  = new Set([
  'ACTIVE', 'IDLE', 'IDLE_A', 'IDLE_B', 'IDLE_C',
  'STANDBY', 'STANDBY_Y', 'STANDBY_Z', 'SLEEP', 'UNKNOWN',
])

type Raw = Record<string, unknown>

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

function validateEntry(e: Raw, i: number): void {
  const ctx = `entry[${i}] id=${JSON.stringify(e.id)}`
  assert(typeof e.id === 'string' && e.id.length > 0, `${ctx}: missing id`)
  assert(typeof e.name === 'string', `${ctx}: missing name`)
  assert(typeof e.match === 'string', `${ctx}: missing match`)
  assert(VALID_PMGMT.has(e.power_mgmt as string), `${ctx}: invalid power_mgmt '${e.power_mgmt}'`)

  // Validate regex compiles
  try { new RegExp(e.match as string, 'i') }
  catch { throw new Error(`${ctx}: match regex is invalid: ${e.match}`) }

  const states = e.states as Raw | undefined
  assert(states != null && typeof states === 'object', `${ctx}: missing states`)
  for (const [key, val] of Object.entries(states)) {
    assert(VALID_STATES.has(key), `${ctx}: unknown state key '${key}'`)
    const se = val as Raw
    assert(VALID_TIERS.has(se.tier as string), `${ctx}.states.${key}: invalid tier '${se.tier}'`)
    if (se.note !== undefined) assert(typeof se.note === 'string', `${ctx}.states.${key}: note must be string`)
  }

  if (e.notes !== undefined) assert(typeof e.notes === 'string', `${ctx}: notes must be string`)

  if (e.variants !== undefined) {
    assert(Array.isArray(e.variants), `${ctx}: variants must be array`)
    for (const [vi, v] of (e.variants as Raw[]).entries()) {
      const vctx = `${ctx}.variants[${vi}]`
      assert(typeof v.match === 'string', `${vctx}: missing match`)
      try { new RegExp(v.match as string, 'i') }
      catch { throw new Error(`${vctx}: match regex is invalid: ${v.match}`) }
      if (v.rpm !== undefined) assert(typeof v.rpm === 'number', `${vctx}: rpm must be number`)
      if (v.source !== undefined) assert(VALID_SOURCES.has(v.source as string), `${vctx}: invalid source '${v.source}'`)
      if (v.wattage !== undefined) {
        assert(typeof v.wattage === 'object', `${vctx}: wattage must be object`)
        for (const [k, w] of Object.entries(v.wattage as Raw)) {
          assert(VALID_STATES.has(k), `${vctx}.wattage: unknown state '${k}'`)
          assert(typeof w === 'number', `${vctx}.wattage.${k}: must be number`)
        }
      }
    }
  }
}

const raw = readFileSync(YAML_PATH, 'utf8')
const entries = parse(raw) as Raw[]

assert(Array.isArray(entries) && entries.length > 0, 'drivedb.yaml must be a non-empty array')
assert((entries.at(-1) as Raw)?.id === 'generic', 'last entry must have id "generic"')

for (const [i, entry] of entries.entries()) validateEntry(entry as Raw, i)

const banner = [
  '// DO NOT EDIT — generated by scripts/build-drivedb.ts from src/drivedb.yaml.',
  '// Run `bun scripts/build-drivedb.ts` from ts/web/ to regenerate.',
  "import type { DriveSpec } from '@spinwatch/shared'",
  '',
].join('\n')

writeFileSync(OUT_PATH, `${banner}export const DRIVE_DB: DriveSpec[] = ${JSON.stringify(entries, null, 2)}\n`)
console.log(`drivedb: wrote ${entries.length} entries → src/drivedb.generated.ts`)
```

- [ ] **Step 2: Run the build script to generate the output**

```bash
cd ts/web && bun scripts/build-drivedb.ts
```

Expected output:
```
drivedb: wrote 6 entries → src/drivedb.generated.ts
```

- [ ] **Step 3: Verify the generated file looks correct**

Open `ts/web/src/drivedb.generated.ts` and confirm:
- It starts with the `// DO NOT EDIT` banner
- It has `import type { DriveSpec } from '@spinwatch/shared'`
- It exports `DRIVE_DB` with 6 entries
- Each entry has `id`, `name`, `match`, `power_mgmt`, `states`

- [ ] **Step 4: Add generated file to `.gitignore` in `ts/web/`**

The generated file is reproducible from the YAML; it should not be checked in. Create `ts/web/.gitignore` if it doesn't exist:

```
src/drivedb.generated.ts
```

- [ ] **Step 5: Commit**

```bash
git add ts/web/scripts/build-drivedb.ts ts/web/.gitignore
git commit -m "feat(web): add drivedb build script — validates and generates drivedb.generated.ts"
```

---

## Task 5: Update `ts/web/src/specs.ts` to use the generated DB

**Files:**
- Modify: `ts/web/src/specs.ts`

The public API (`matchSpec`, `resolveTier`) keeps identical signatures. `resolveVariant` is added. The inline data and old `DriveSpec`/`Tier` definitions are removed — they now come from shared and generated.

`resolveTier` normalises `'ACTIVE or IDLE'` to `'ACTIVE'` internally so the function is safe to call with pre- or post-normalised strings (existing tests pass `'ACTIVE or IDLE'` directly).

- [ ] **Step 1: Run existing tests to establish baseline**

```bash
cd ts/web && bun test src/specs.test.ts
```

Expected: all tests pass (they currently run against the old inline DB).

- [ ] **Step 2: Replace `ts/web/src/specs.ts`**

```typescript
// Drive spec system — maps drive model strings to power management type and
// translates raw smartctl power state strings to normalized display tiers.
//
// Data source: src/drivedb.yaml (compiled to src/drivedb.generated.ts by
// scripts/build-drivedb.ts — run `bun scripts/build-drivedb.ts` after edits).
//
// Public API (signatures unchanged from old inline version):
//   matchSpec(model)          → DriveSpec
//   resolveTier(state, spec)  → Tier
//   resolveVariant(model, spec) → DriveVariant | null  (new)

import type { DriveSpec, Tier, RawPowerState, DriveVariant } from '@spinwatch/shared'
import { DRIVE_DB } from './drivedb.generated'

export type { DriveSpec, Tier, DriveVariant }

// Compile regexes once at module load. DRIVE_DB must have 'generic' last.
const compiled = DRIVE_DB.map(spec => ({
  spec,
  re: new RegExp(spec.match, 'i'),
  variants: spec.variants?.map(v => ({ variant: v, re: new RegExp(v.match, 'i') })),
}))

const GENERIC_ENTRY = compiled.at(-1)!

export function matchSpec(model: string | null | undefined): DriveSpec {
  if (!model) return GENERIC_ENTRY.spec
  return compiled.find(e => e.re.test(model))?.spec ?? GENERIC_ENTRY.spec
}

// resolveTier normalises 'ACTIVE or IDLE' → 'ACTIVE' before lookup so it is
// safe to call with either pre- or post-normalised state strings.
export function resolveTier(rawState: string, spec: DriveSpec): Tier {
  const key = normalizeStateKey(rawState)
  return spec.states[key as RawPowerState]?.tier ?? 'sleep'
}

// resolveVariant returns the first DriveVariant whose match regex matches model,
// or null if the spec has no variants or none match.
export function resolveVariant(model: string | null | undefined, spec: DriveSpec): DriveVariant | null {
  if (!model || !spec.variants?.length) return null
  const entry = compiled.find(e => e.spec.id === spec.id)
  if (!entry?.variants) return null
  return entry.variants.find(v => v.re.test(model))?.variant ?? null
}

function normalizeStateKey(raw: string): string {
  const up = raw.trim().toUpperCase()
  return up === 'ACTIVE OR IDLE' ? 'ACTIVE' : up
}
```

- [ ] **Step 3: Run existing tests — they must all pass**

```bash
cd ts/web && bun test src/specs.test.ts
```

Expected: all existing tests pass. If any fail, the YAML patterns or tier mappings diverge from the old inline data — fix the YAML before proceeding.

- [ ] **Step 4: Run TypeScript check**

```bash
cd ts/web && bunx tsc --noEmit
```

Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add ts/web/src/specs.ts
git commit -m "refactor(web): replace inline DriveSpec array with YAML-backed generated DB

matchSpec/resolveTier signatures unchanged; adds resolveVariant() for
wattage variant lookup. Types move to @spinwatch/shared."
```

---

## Task 6: Add tests for new behaviour

**Files:**
- Modify: `ts/web/src/specs.test.ts`

Add test suites for `resolveVariant` and for accessing state/drive-level notes. The existing suites are not changed.

- [ ] **Step 1: Update the import line at the top of `ts/web/src/specs.test.ts`**

Change the existing import (line 2):

```typescript
// before
import { matchSpec, resolveTier } from './specs'

// after
import { matchSpec, resolveTier, resolveVariant } from './specs'
```

- [ ] **Step 2: Append the new test suites to the end of `ts/web/src/specs.test.ts`**

```typescript
describe('resolveVariant', () => {
  test('returns null for a spec with no variants', () => {
    const spec = matchSpec('ST16000NM000J')  // seagate-exos — no variants in YAML
    expect(resolveVariant('ST16000NM000J', spec)).toBeNull()
  })

  test('returns null for null or undefined model', () => {
    const spec = matchSpec('HGST HDN724040ALE614')
    expect(resolveVariant(null, spec)).toBeNull()
    expect(resolveVariant(undefined, spec)).toBeNull()
  })

  test('returns matching variant for HGST HDN724040ALE614', () => {
    const spec = matchSpec('HGST HDN724040ALE614')
    const variant = resolveVariant('HGST HDN724040ALE614', spec)
    expect(variant).not.toBeNull()
    expect(variant?.rpm).toBe(7200)
    expect(variant?.source).toBe('datasheet')
    expect(variant?.wattage?.['ACTIVE']).toBe(5.4)
    expect(variant?.wattage?.['IDLE']).toBe(4.1)
    expect(variant?.wattage?.['STANDBY']).toBe(0.7)
  })

  test('returns different variant for HGST HDN726060ALE614', () => {
    const spec = matchSpec('HGST HDN726060ALE614')
    const variant = resolveVariant('HGST HDN726060ALE614', spec)
    expect(variant).not.toBeNull()
    expect(variant?.wattage?.['ACTIVE']).toBe(6.2)
  })

  test('returns null when model matches spec but no variant regex matches', () => {
    // Model matches hgst-deskstar-nas family but not any variant regex
    const spec = matchSpec('HGST HDN999999ALE614')
    const variant = resolveVariant('HGST HDN999999ALE614', spec)
    expect(variant).toBeNull()
  })
})

describe('state notes', () => {
  test('IDLE_A on seagate-exos has a note', () => {
    const spec = matchSpec('ST16000NM000J')
    expect(spec.states['IDLE_A']?.note).toContain('Load_Cycle_Count')
  })

  test('ACTIVE on seagate-exos has no note', () => {
    const spec = matchSpec('ST16000NM000J')
    expect(spec.states['ACTIVE']?.note).toBeUndefined()
  })

  test('IDLE on hgst-deskstar-nas has a note about APM', () => {
    const spec = matchSpec('HGST HDN726060ALE614')
    expect(spec.states['IDLE']?.note).toContain('APM')
  })
})

describe('drive-level notes', () => {
  test('seagate-exos has drive-level notes mentioning EPC', () => {
    const spec = matchSpec('ST16000NM000J')
    expect(spec.notes).toContain('EPC')
  })

  test('wd-red-pro has no drive-level notes', () => {
    const spec = matchSpec('WD4003FFBX')
    expect(spec.notes).toBeUndefined()
  })

  test('generic has drive-level notes', () => {
    const spec = matchSpec('TOTALLY-UNKNOWN-DRIVE')
    expect(spec.notes).toContain('Fallback')
  })
})
```

- [ ] **Step 3: Run all tests**

```bash
cd ts/web && bun test src/specs.test.ts
```

Expected: all tests pass, including the new suites.

- [ ] **Step 4: Commit**

```bash
git add ts/web/src/specs.test.ts
git commit -m "test(web): add resolveVariant, state notes, and drive notes test coverage"
```

---

## Task 7: Wire the build script into the Taskfile

**Files:**
- Modify: `ts/web/Taskfile.yml`

The generated file must exist before TypeScript type-checking or tests run. Add a `drivedb:build` task and make `build` and `test` depend on it.

- [ ] **Step 1: Update `ts/web/Taskfile.yml`**

```yaml
version: '3'

tasks:
  drivedb:build:
    desc: Generate src/drivedb.generated.ts from src/drivedb.yaml
    dir: ts/web
    sources:
      - src/drivedb.yaml
    generates:
      - src/drivedb.generated.ts
    cmds:
      - bun scripts/build-drivedb.ts

  build:
    desc: Type-check the web server
    dir: ts/web
    deps: [drivedb:build]
    cmds:
      - bunx tsc --noEmit

  test:
    desc: Run web server tests
    dir: ts/web
    deps: [drivedb:build]
    cmds:
      - bun test

  dev:
    desc: Start web server with hot reload (needs DB_PATH)
    dir: ts/web
    deps: [drivedb:build]
    cmds:
      - bun run --watch src/index.ts
```

The `sources`/`generates` fields let Task skip the generation step when the YAML hasn't changed.

- [ ] **Step 2: Run the full task suite to confirm end-to-end**

```bash
task web:build
task web:test
```

Expected: `drivedb:build` runs first (prints `drivedb: wrote 6 entries`), then build and tests complete without errors.

- [ ] **Step 3: Commit**

```bash
git add ts/web/Taskfile.yml
git commit -m "chore(web): wire drivedb:build into build, test, and dev tasks

Taskfile uses sources/generates so generation is skipped when drivedb.yaml
is unchanged."
```

---

## Verification

End-to-end check after all tasks complete:

```bash
# From repo root
task build   # should include drivedb generation, tsc for all packages
task test    # should run all suites including new specs tests

# Spot-check the generated file exists and has 6 entries
grep -c '"id"' ts/web/src/drivedb.generated.ts
# Expected: 6

# Confirm loop.ts still compiles (it calls matchSpec/resolveTier)
cd ts/web && bunx tsc --noEmit
```

---

## Out of scope (tracked as GitHub issues)

| Issue | Description |
|---|---|
| [#16](https://github.com/justo/spinwatch/issues/16) | Go: Define typed `RawPowerState` constants in probe |
| [#17](https://github.com/justo/spinwatch/issues/17) | Community submission UI and intake pipeline |
| [#18](https://github.com/justo/spinwatch/issues/18) | Runtime drive discovery — probe EPC/APM support |
| [#19](https://github.com/justo/spinwatch/issues/19) | HDDDB seed script from smartmontools `drivedb.h` (check GPL licence first) |
| [#20](https://github.com/justo/spinwatch/issues/20) | Display and configure EPC timer settings per drive |
| — | Update `ts/frontend` to consume `Tier` from `@spinwatch/shared` instead of its own definition |
