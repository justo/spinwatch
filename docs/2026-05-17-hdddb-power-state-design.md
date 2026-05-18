# HDDDB & Power State Design

**Date:** 2026-05-17  
**Issues:** [#14](https://github.com/justo/spinwatch/issues/14) (power state enums), [#10](https://github.com/justo/spinwatch/issues/10) (HDDDB)  
**Status:** Approved — implementation pending

---

## Context

SpinWatch needs to display meaningful drive power state information in the dashboard and timeline. The codebase currently has two partially-overlapping concerns:

1. **Raw power state strings** — verbatim from smartctl (`"IDLE_B"`, `"STANDBY_Z"`, etc.), no type safety, passed as `string` throughout the stack.
2. **`Tier`** — a 3-value user-facing abstraction (`spinning | low_power | sleep`) defined independently in both `ts/web/src/specs.ts` and `ts/frontend/src/api/index.ts`.

Additionally, the hand-maintained `specs.ts` (6 model entries) will not scale. The goal is a proper model database — the **HDDDB** — that catalogs per-model power state behaviour, wattage data, and known quirks, with a schema designed for community contributions over time.

---

## Background Research

### ATA Power States

Drives report power state via ATA CHECK POWER MODE (opcode `0xE5`). Two standards govern which states are available:

**APM (Advanced Power Management)** — older standard, single 8-bit value (1–254) controls drive behaviour. Drives report only three states:

| Raw State | Meaning |
|---|---|
| `ACTIVE` | Doing I/O, full RPM |
| `IDLE` | Not doing I/O, still spinning at full RPM |
| `STANDBY` | Spun down |

No sub-states. No reduced-RPM idle. APM drives are simple to map.

**EPC (Enhanced Power Control, ACS-4, ~2014+)** — named states with configurable timers. Drive advertises which states it supports:

| Raw State | Meaning |
|---|---|
| `ACTIVE` | Doing I/O |
| `IDLE_A` | Full RPM, electronics partially dimmed |
| `IDLE_B` | Full RPM, heads unloaded/on ramp |
| `IDLE_C` | **Reduced RPM** — only genuinely lower-power idle state |
| `STANDBY_Y` | Spun down, faster spinup path |
| `STANDBY` / `STANDBY_Z` | Fully spun down |
| `SLEEP` | Deepest sleep; may require power cycle on some firmware |

Note: smartmontools < 7.5 may report `"ACTIVE or IDLE"` instead of a named state. The probe normalises this to `"ACTIVE"` via `normalizePowerMode()` in `ts/web/src/poller/state-machine.ts`.

### Physical Wattage Reality

Research from manufacturer datasheets and third-party benchmarks (StoredBits, StorageReview, Seagate PowerChoice whitepaper) shows that meaningful power tiers in practice reduce to **three**, not five or eight:

| Physical tier | States | Typical wattage (3.5" NAS) |
|---|---|---|
| Spinning at full RPM | `ACTIVE`, `IDLE`, `IDLE_A`, `IDLE_B` | 5–10 W |
| Reduced RPM | `IDLE_C` | ~1–2 W less than full-RPM idle |
| Spun down | `STANDBY_Y`, `STANDBY`, `STANDBY_Z`, `SLEEP` | 0.5–2 W |

Key findings:
- **IDLE_A vs IDLE_B differ by ~0.3–0.5 W** — indistinguishable to a user, same power tier.
- **IDLE_C is real but rare** — reduced RPM, only present on a subset of EPC drives. This is the natural `low_power` boundary.
- **STANDBY vs SLEEP are nearly identical in wattage** (~0.5–2 W); the distinction matters for wake latency, not power draw.
- **APM drives have no `low_power` tier** — `IDLE` on an APM drive is still full RPM.
- **Wattage varies by capacity and RPM** within the same model family (e.g. WD Red Plus 2 TB at 5400 RPM draws ~4.5 W active; 14 TB at 7200 RPM draws ~7.1 W).

### Existing Code

| File | Purpose |
|---|---|
| `probe/internal/drives/smartctl.go` | State detection; returns raw string |
| `ts/web/src/poller/state-machine.ts` | `normalizePowerMode()`, `isSleep()`, `StateTracker` |
| `ts/web/src/specs.ts` | Hand-maintained `DriveSpec[]` with `stateMap` |
| `ts/shared/src/index.ts` | Empty — intended shared type boundary |
| `docs/SPECS-BUILDTIME-DB.md` | Earlier design sketch for HDDDB |

---

## Design Decisions

### 1. Keep `Tier` as the canonical user-facing enum

`Tier = 'spinning' | 'low_power' | 'sleep'` maps cleanly to the three physical power tiers above. Expanding it would add complexity without adding user-visible value. **`Tier` is unchanged.**

### 2. Define `RawPowerState` as a typed enum in shared types

Raw state strings are currently untyped (`string`) throughout the stack. A `RawPowerState` union type in `ts/shared` makes the probe→web→frontend pipeline type-safe and makes HDDDB state map keys compiler-checked.

### 3. YAML-backed HDDDB replaces `specs.ts`

A `web/src/drivedb.yaml` file replaces the hand-maintained TypeScript. Reasons:
- YAML diffs well, is community-contribution-friendly, and doesn't require TypeScript knowledge to edit.
- A build script generates the typed `DriveSpec[]` array at build time.
- The existing `matchSpec()` / `resolveTier()` exported API stays unchanged for consumers.

### 4. Per-state notes are first-class

Each state entry in a HDDDB record can carry an optional `note` string describing known quirks, firmware bugs, or model variant caveats. Notes surface in the UI alongside live drive data.

### 5. Optional `variants` array for wattage data

Wattage varies by capacity and RPM within a model family but tier mapping does not. The schema separates these concerns: tier mapping lives at the entry level (applies to all variants); wattage lives in optional `variants` with their own `match` regex, `rpm`, and `source` fields. Entries without `variants` are fully valid — wattage is simply `null`.

### 6. `DiscoveredProfile` shape for future community submissions

Runtime probe discovery (future scope) will produce a `DiscoveredProfile` — a structured record of what was observed on a specific connected drive. This is the payload the user will be prompted to submit to the SpinWatch project. The shape mirrors the HDDDB entry format so accepted submissions drop in with minimal transformation.

---

## Schema

### `RawPowerState` and `Tier` (shared types)

```typescript
// ts/shared/src/index.ts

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

export type Tier = 'spinning' | 'low_power' | 'sleep'

export type PowerMgmt = 'apm' | 'epc' | 'both' | 'unknown'

export type WattageSource = 'datasheet' | 'measured' | 'review' | 'community'

export type StateEntry = {
  tier: Tier
  note?: string
}

export type DriveVariant = {
  match: string               // regex string against model; compiled at runtime
  rpm?: number
  source?: WattageSource
  wattage?: Partial<Record<RawPowerState, number>>
}

export type DriveSpec = {
  id: string                  // stable kebab-case identifier
  name: string                // human-readable display name
  match: string               // regex string against model from smartctl
  power_mgmt: PowerMgmt
  states: Partial<Record<RawPowerState, StateEntry>>
  notes?: string              // drive-level caveats
  variants?: DriveVariant[]  // optional; wattage data per capacity/RPM variant
}
```

### YAML format (`web/src/drivedb.yaml`)

The YAML schema mirrors the TypeScript types above. Each top-level list item is one `DriveSpec`.

#### Full example — WD Red Plus (EPC)

```yaml
- id: wd-red-plus
  name: "WD Red Plus"
  match: "^WD(20|40|60|80|100|120|140|160)EFZX$"
  power_mgmt: epc
  states:
    ACTIVE:    { tier: spinning }
    IDLE_A:    { tier: spinning }
    IDLE_B:    { tier: spinning }
    IDLE_C:
      tier: low_power
      note: "Confirmed reduced RPM. Present on 4 TB+; absent on ≤2 TB variants."
    STANDBY_Y: { tier: sleep }
    STANDBY:   { tier: sleep }
    SLEEP:
      tier: sleep
      note: "Requires power cycle to recover on firmware < 81.00A81."
  notes: "EPC only; no legacy APM support. IDLE_C timer defaults to 6000 ms."
  variants:
    - match: "^WD(20|40)EFZX$"
      rpm: 5400
      source: datasheet
      wattage: { ACTIVE: 4.5, IDLE_A: 2.8, STANDBY: 0.5 }
    - match: "^WD(60|80|100|120|140|160)EFZX$"
      rpm: 7200
      source: datasheet
      wattage: { ACTIVE: 6.0, IDLE_A: 3.2, STANDBY: 0.8 }
```

#### Full example — HGST Deskstar NAS (APM only)

```yaml
- id: hgst-deskstar-nas
  name: "HGST Deskstar NAS"
  match: "^HDN7[24]([46]|10)0ALE6[0-9]{2}$"
  power_mgmt: apm
  states:
    ACTIVE:  { tier: spinning }
    IDLE:
      tier: spinning
      note: >
        APM drive — IDLE is still full RPM. smartmontools < 7.5 may report
        'ACTIVE or IDLE'; normalize to ACTIVE before lookup.
    STANDBY: { tier: sleep }
  notes: "APM only; no EPC sub-states. No low_power tier is reachable on this model."
  variants:
    - match: "^HDN724040ALE6[0-9]{2}$"
      rpm: 7200
      source: datasheet
      wattage: { ACTIVE: 5.4, IDLE: 4.1, STANDBY: 0.7 }
    - match: "^HDN726060ALE6[0-9]{2}$"
      rpm: 7200
      source: datasheet
      wattage: { ACTIVE: 6.2, IDLE: 4.8, STANDBY: 0.8 }
```

#### Full example — Seagate Exos X16 (EPC, enterprise)

```yaml
- id: seagate-exos-x16
  name: "Seagate Exos X16"
  match: "^ST(10|12|14|16)000NM00[0-9][0-9]$"
  power_mgmt: epc
  states:
    ACTIVE:    { tier: spinning }
    IDLE_A:    { tier: spinning }
    IDLE_B:    { tier: spinning }
    IDLE_C:    { tier: low_power }
    STANDBY_Y: { tier: sleep }
    STANDBY:   { tier: sleep }
    SLEEP:
      tier: sleep
      note: "PowerChoice SLEEP — drive responds to COMRESET but not to normal ATA commands."
  notes: >
    Seagate PowerChoice technology. EPC timers are configurable via hdparm or
    Seagate SeaChest. Default IDLE_C timer is 0 (disabled); must be enabled explicitly.
  variants:
    - match: "^ST(10|12)000NM00[0-9][0-9]$"
      rpm: 7200
      source: datasheet
      wattage: { ACTIVE: 9.0, IDLE_A: 5.3, IDLE_C: 4.2, STANDBY: 1.0 }
    - match: "^ST(14|16)000NM00[0-9][0-9]$"
      rpm: 7200
      source: datasheet
      wattage: { ACTIVE: 10.0, IDLE_A: 5.8, IDLE_C: 4.5, STANDBY: 1.0 }
```

#### Generic fallback entry

Every lookup falls back to this if no model match is found. Tier mapping uses the conservative interpretation of each raw state.

```yaml
- id: generic
  name: "Generic / Unknown"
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

---

## Matching Algorithm

```
1. Iterate entries in order (generic must be last).
2. Compile entry.match as a regex; test against drive model string.
3. On first match, use that entry's `states` map for tier resolution.
4. If the entry has `variants`, also iterate variants in order:
   a. Compile variant.match; test against the same model string.
   b. On first variant match, use that variant's `wattage` and `rpm`.
   c. If no variant matches, wattage = null, rpm = null.
5. Cache compiled regexes at startup.
```

---

## Build Process

A script (`scripts/build-drivedb.ts`) reads `web/src/drivedb.yaml` and emits `web/src/drivedb.generated.ts`:

```typescript
// web/src/drivedb.generated.ts  — DO NOT EDIT, generated by scripts/build-drivedb.ts
import type { DriveSpec } from '@spinwatch/shared'
export const DRIVE_DB: DriveSpec[] = [ /* ... */ ]
```

The existing `matchSpec()` and `resolveTier()` functions in `specs.ts` are updated to import from `drivedb.generated.ts` instead of their inline array. The exported API surface is unchanged.

Build integration: `scripts/build-drivedb.ts` runs as part of `task build` before TypeScript compilation.

---

## `DiscoveredProfile` (future community submissions)

When the probe inspects a connected drive and determines its power management capabilities at runtime, it produces a `DiscoveredProfile`. This is separate from the HDDDB — it is not stored in the running database. Instead, it is packaged and the user is prompted to submit it to the SpinWatch project, where it will be reviewed and merged into `drivedb.yaml`.

```typescript
// ts/shared/src/index.ts

export type DiscoveredProfile = {
  model: string                          // raw model string from smartctl
  serial_prefix: string                  // first 4 chars only (privacy)
  firmware: string
  power_mgmt_detected: PowerMgmt
  observed_states: RawPowerState[]       // states actually reported by the drive
  smartctl_version: string
  submitted_at?: string                  // ISO 8601; stamped when packaged
}
```

The submission payload format is intentionally close to a HDDDB entry — accepted submissions map directly to new or updated YAML records.

> **Future scope:** The probe-side discovery logic, submission UI, and server-side intake pipeline are not designed here. This document only defines the data shape that those systems will produce and consume.

---

## Extensibility

Adding new per-state or per-variant fields is low-friction:

1. Add an optional field to the YAML schema (existing entries need not be updated).
2. Update the build script to include it in the generated type.
3. Add the optional field to the corresponding TypeScript type in `ts/shared`.

**Example — adding wattage ranges instead of single values:**

```yaml
# future: replace scalar wattage with a range object
wattage:
  ACTIVE: { min: 5.7, max: 7.1 }
  STANDBY: { min: 0.5, max: 0.8 }
```

```typescript
type WattageValue = number | { min: number; max: number }
type DriveVariant = {
  // ...
  wattage?: Partial<Record<RawPowerState, WattageValue>>
}
```

Existing scalar entries remain valid; the consumer checks `typeof value === 'number'`.

**Example — adding form factor:**

```yaml
- id: wd-red-plus
  form_factor: 3.5   # new optional field
  # ...
```

```typescript
type DriveSpec = {
  // ...
  form_factor?: 2.5 | 3.5
}
```

---

## What This Document Does Not Cover

- **Go-side enum** — the probe currently returns state as `string`. A matching Go `const` block for raw state values is a small follow-on to #14.
- **Runtime probe discovery** — the system that queries connected drives to populate `DiscoveredProfile`.
- **Community submission UI and intake pipeline** — the UI prompt, network transport, and server-side review workflow.
- **Sync scripts** — tooling to seed `drivedb.yaml` from smartmontools' `drivedb.h` (outlined in `docs/SPECS-BUILDTIME-DB.md`).
- **EPC timer configuration** — reading and displaying per-drive EPC timer settings is a separate feature.
