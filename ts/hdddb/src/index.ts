// Drive spec system — maps drive model strings to power management type and
// translates raw smartctl power state strings to normalized display tiers.
//
// Data source: ../data/hdddb.yaml (compiled to ../data/generated/hdddb.ts by
// scripts/build.ts — run `bun scripts/build.ts` after edits).
//
// Public API (signatures unchanged from old inline version):
//   matchSpec(model)            → DriveSpec
//   resolveTier(state, spec)    → Tier
//   resolveVariant(model, spec) → DriveVariant | null  (new)

import type { DriveSpec, Tier, RawPowerState, DriveVariant } from '@spinwatch/shared'
import { HDDDB } from '../data/generated/hdddb'

export type { DriveSpec, Tier, DriveVariant }

// Compile regexes once at module load. HDDDB must have 'generic' last.
const compiled = HDDDB.map((spec) => ({
  spec,
  re: new RegExp(spec.match, 'i'),
  variants: spec.variants?.map((v) => ({ variant: v, re: new RegExp(v.match, 'i') })),
}))

const GENERIC_ENTRY = compiled.at(-1)!

export function matchSpec(model: string | null | undefined): DriveSpec {
  if (!model) return GENERIC_ENTRY.spec
  return compiled.find((e) => e.re.test(model))?.spec ?? GENERIC_ENTRY.spec
}

// resolveTier normalises 'ACTIVE or IDLE' → 'ACTIVE' before lookup so it is
// safe to call with either pre- or post-normalised state strings.
export function resolveTier(rawState: string, spec: DriveSpec): Tier {
  const key = normalizeStateKey(rawState)
  return spec.states?.[key as RawPowerState]?.tier ?? 'sleep'
}

// resolveVariant returns the first DriveVariant whose match regex matches model,
// or null if the spec has no variants or none match.
export function resolveVariant(
  model: string | null | undefined,
  spec: DriveSpec,
): DriveVariant | null {
  if (!model || !spec.variants?.length) return null
  const entry = compiled.find((e) => e.spec.match === spec.match)
  if (!entry?.variants) return null
  return entry.variants.find((v) => v.re.test(model))?.variant ?? null
}

function normalizeStateKey(raw: string): string {
  const up = raw.trim().toUpperCase()
  return up === 'ACTIVE OR IDLE' ? 'ACTIVE' : up
}
