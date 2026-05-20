import { describe, test, expect } from 'bun:test'
import { matchSpec, resolveTier, resolveVariant } from './index'

describe('matchSpec', () => {
  test('matches Seagate Exos by model string', () => {
    expect(matchSpec('ST16000NM000J').name).toBe('Seagate Exos')
    expect(matchSpec('ST12000NM001G').name).toBe('Seagate Exos')
  })

  test('matches Seagate IronWolf by model string', () => {
    expect(matchSpec('ST4000VN008').name).toBe('Seagate IronWolf / IronWolf Pro')
    expect(matchSpec('ST8000VN004').name).toBe('Seagate IronWolf / IronWolf Pro')
  })

  test('matches HGST Deskstar NAS by model string', () => {
    expect(matchSpec('HGST HDN726060ALE614').name).toBe('HGST Deskstar NAS')
    expect(matchSpec('HGST HDN724040ALE614').name).toBe('HGST Deskstar NAS')
  })

  test('matches WD Red Pro by model string', () => {
    expect(matchSpec('WD4003FFBX').name).toBe('WD Red Pro')
    expect(matchSpec('WD101EFBX').name).toBe('WD Red Pro')
  })

  test('returns generic for unrecognised model', () => {
    expect(matchSpec('UNKNOWN-XYZ-9000').match).toBe('.*')
  })

  test('returns generic for null or undefined', () => {
    expect(matchSpec(null).match).toBe('.*')
    expect(matchSpec(undefined).match).toBe('.*')
  })
})

describe('resolveTier — Seagate Exos (EPC)', () => {
  const spec = matchSpec('ST16000NM000J')

  test('ACTIVE and ACTIVE or IDLE → spinning', () => {
    expect(resolveTier('ACTIVE', spec)).toBe('spinning')
    expect(resolveTier('ACTIVE or IDLE', spec)).toBe('spinning')
  })

  test('IDLE_A and IDLE_B → spinning', () => {
    expect(resolveTier('IDLE_A', spec)).toBe('spinning')
    expect(resolveTier('IDLE_B', spec)).toBe('spinning')
  })

  test('IDLE_C → low_power', () => {
    expect(resolveTier('IDLE_C', spec)).toBe('low_power')
  })

  test('STANDBY_Y, STANDBY, STANDBY_Z, SLEEP → sleep', () => {
    expect(resolveTier('STANDBY_Y', spec)).toBe('sleep')
    expect(resolveTier('STANDBY', spec)).toBe('sleep')
    expect(resolveTier('STANDBY_Z', spec)).toBe('sleep')
    expect(resolveTier('SLEEP', spec)).toBe('sleep')
  })
})

describe('resolveTier — HGST Deskstar NAS (APM)', () => {
  const spec = matchSpec('HGST HDN726060ALE614')

  test('ACTIVE and ACTIVE or IDLE → spinning', () => {
    expect(resolveTier('ACTIVE', spec)).toBe('spinning')
    expect(resolveTier('ACTIVE or IDLE', spec)).toBe('spinning')
  })

  test('IDLE → spinning (APM drives have no low_power tier)', () => {
    expect(resolveTier('IDLE', spec)).toBe('spinning')
  })

  test('STANDBY → sleep', () => {
    expect(resolveTier('STANDBY', spec)).toBe('sleep')
  })
})

describe('resolveTier — fallback', () => {
  test('unrecognised state string → sleep', () => {
    const spec = matchSpec('ST16000NM000J')
    expect(resolveTier('UNKNOWN_STATE', spec)).toBe('sleep')
  })
})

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
    const spec = matchSpec('HGST HDN999999ALE614')
    const variant = resolveVariant('HGST HDN999999ALE614', spec)
    expect(variant).toBeNull()
  })
})

describe('state notes', () => {
  test('IDLE_A on seagate-exos has a note', () => {
    const spec = matchSpec('ST16000NM000J')
    expect(spec.states?.['IDLE_A']?.note).toContain('Load_Cycle_Count')
  })

  test('ACTIVE on seagate-exos has no note', () => {
    const spec = matchSpec('ST16000NM000J')
    expect(spec.states?.['ACTIVE']?.note).toBeUndefined()
  })

  test('IDLE on hgst-deskstar-nas has a note about APM', () => {
    const spec = matchSpec('HGST HDN726060ALE614')
    expect(spec.states?.['IDLE']?.note).toContain('APM')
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
