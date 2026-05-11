// Drive spec system — maps drive model strings to power management type and
// translates raw smartctl power state strings to normalized display tiers.
//
// Raw state strings come from the ATA CHECK POWER MODE command (opcode 0xE5)
// via `smartctl -j -n standby -i`. The exact set depends on drive and smctl version:
//
//   smctl >= 7.5 on ACS-4/EPC drives: "ACTIVE or IDLE", "IDLE_A", "IDLE_B",
//     "IDLE_C", "STANDBY_Y", "STANDBY", "SLEEP"
//   smctl >= 7.5 on ACS-2/APM drives: "ACTIVE or IDLE", "IDLE", "STANDBY"
//   smctl < 7.5 (current TrueNAS 7.4): exit-code fallback only → "ACTIVE" or "STANDBY"
//
// EPC sub-states (IDLE_A/B/C, STANDBY_Y) require BOTH an ACS-4 drive AND smctl >= 7.5.
// Until TrueNAS ships smctl 7.5, all active drives report "ACTIVE" and all spun-down
// drives report "STANDBY", regardless of drive type.

export type Tier = 'spinning' | 'low_power' | 'sleep'

export type DriveSpec = {
  id: string
  name: string
  modelPattern: RegExp
  // What power management standard the drive uses.
  // apm  = Advanced Power Management (ACS-2, older/consumer) — hdparm -B sets level
  // epc  = Extended Power Conditions (ACS-4, enterprise) — EPC timers control states
  // both = supports both (some WD drives)
  powerManagement: 'apm' | 'epc' | 'both' | 'unknown'
  // Maps raw smartctl power_mode.name → display tier.
  // Must include both EPC sub-state names (future) and fallback names (current).
  stateMap: Record<string, Tier>
  warnings?: string[]
}

// Ordered: first match wins. generic must be last.
export const specs: DriveSpec[] = [
  {
    id: 'seagate-exos',
    name: 'Seagate Exos',
    // ST16000NM000J, ST12000NM001G, ST16000NM001G, ST10000NM0016, etc.
    modelPattern: /^ST\d+N[MTE]/i,
    powerManagement: 'epc',
    stateMap: {
      // smctl >= 7.5: full EPC sub-state granularity (ACS-4, opcode 0xE5 extended bytes)
      'ACTIVE':     'spinning',   // normalised from "ACTIVE or IDLE" (0xFF)
      'ACTIVE or IDLE': 'spinning',
      'IDLE_A':     'spinning',   // 0x81 — full RPM, electronics dimmed
      'IDLE_B':     'spinning',   // 0x82 — full RPM, heads on ramp
      'IDLE_C':     'low_power',  // 0x83 — reduced RPM (lowest idle with motor spinning)
      'STANDBY_Y':  'sleep',      // 0x01 — spun down, faster spinup path
      'STANDBY':    'sleep',      // 0x00 — spun down (STANDBY_Z in EPC terms)
      'STANDBY_Z':  'sleep',      // alias kept for any legacy values
      'SLEEP':      'sleep',      // command failure — deepest sleep
    },
    warnings: [
      'APM not supported — EPC only. TrueNAS APM setting has no effect on these drives.',
      'IDLE_A↔IDLE_B oscillation accumulates Load_Cycle_Count — monitor with smartctl -A.',
      'hdparm -C returns "unknown" on Exos drives — use smartctl -n standby for state checks.',
      'STANDBY_Y/Z distinction not visible until smartmontools >= 7.5 ships on TrueNAS.',
    ],
  },
  {
    id: 'seagate-ironwolf',
    name: 'Seagate IronWolf / IronWolf Pro',
    // ST4000VN008, ST8000VN004, ST12000VN0008, etc.
    modelPattern: /^ST\d+VN/i,
    powerManagement: 'epc',
    stateMap: {
      'ACTIVE':     'spinning',
      'ACTIVE or IDLE': 'spinning',
      'IDLE_A':     'spinning',
      'IDLE_B':     'spinning',
      'IDLE_C':     'low_power',
      'STANDBY_Y':  'sleep',
      'STANDBY':    'sleep',
      'STANDBY_Z':  'sleep',
      'SLEEP':      'sleep',
    },
    warnings: [
      'APM not supported — EPC only (PowerChoice feature).',
      'STANDBY_Y/Z distinction not visible until smartmontools >= 7.5 ships on TrueNAS.',
    ],
  },
  {
    id: 'hgst-deskstar-nas',
    name: 'HGST Deskstar NAS',
    // HGST HDN726060ALE614, HGST HDN724040ALE614, etc.
    // model_name field from smartctl includes "HGST HDN..."
    modelPattern: /HGST\s+HDN/i,
    powerManagement: 'apm',
    stateMap: {
      // ACS-2 / APM drives only return three states from CHECK POWER MODE (0xE5):
      // 0xFF → "ACTIVE or IDLE" (normalised to "ACTIVE"), 0x80 → "IDLE", 0x00 → "STANDBY"
      // No EPC sub-states — IDLE_A/B/C and STANDBY_Y will never appear for these drives.
      'ACTIVE':     'spinning',   // 0xFF normalised
      'ACTIVE or IDLE': 'spinning',
      'IDLE':       'spinning',   // 0x80 — APM idle (heads may be parked by APM, still spinning)
      'STANDBY':    'sleep',      // 0x00 — spun down
      'SLEEP':      'sleep',
    },
    warnings: [
      'APM-only drive (ACS-2). EPC sub-states (IDLE_A/B/C) do not apply.',
      'low_power tier is not detectable — drive reports only IDLE or STANDBY.',
      'APM level set via hdparm -B or TrueNAS Storage → Disks APM setting.',
    ],
  },
  {
    id: 'wd-red-pro',
    name: 'WD Red Pro',
    // WD4003FFBX, WD6003FFBX, WD8003FFBX, WD101EFBX, etc.
    modelPattern: /^WD\d+(EFBX|FFBX)/i,
    powerManagement: 'epc',
    stateMap: {
      'ACTIVE':     'spinning',
      'ACTIVE or IDLE': 'spinning',
      'IDLE_A':     'spinning',
      'IDLE_B':     'spinning',
      'IDLE_C':     'low_power',
      'STANDBY_Y':  'sleep',
      'STANDBY':    'sleep',
      'STANDBY_Z':  'sleep',
      'SLEEP':      'sleep',
    },
  },
  {
    id: 'wd-gold',
    name: 'WD Gold / Ultrastar DC HC',
    // WD2005FBYZ, WD4002FYYZ, WDC HC570, etc.
    modelPattern: /^(WD\d+F[YB]YZ|WDC?\s*HC)/i,
    powerManagement: 'both',
    stateMap: {
      'ACTIVE':     'spinning',
      'ACTIVE or IDLE': 'spinning',
      'IDLE':       'spinning',
      'IDLE_A':     'spinning',
      'IDLE_B':     'spinning',
      'IDLE_C':     'low_power',
      'STANDBY_Y':  'sleep',
      'STANDBY':    'sleep',
      'STANDBY_Z':  'sleep',
      'SLEEP':      'sleep',
    },
  },
  // genericSpec is appended below; defined separately so matchSpec can
  // reference it directly without a `specs[last]` lookup that TypeScript's
  // noUncheckedIndexedAccess would type as `DriveSpec | undefined`.
]

const genericSpec: DriveSpec = {
  id: 'generic',
  name: 'Generic / Unknown Drive',
  modelPattern: /.*/,
  powerManagement: 'unknown',
  stateMap: {
    'ACTIVE':     'spinning',
    'ACTIVE or IDLE': 'spinning',
    'IDLE':       'spinning',
    'IDLE_A':     'spinning',
    'IDLE_B':     'spinning',
    'IDLE_C':     'low_power',
    'STANDBY_Y':  'sleep',
    'STANDBY':    'sleep',
    'STANDBY_Z':  'sleep',
    'SLEEP':      'sleep',
  },
}
specs.push(genericSpec)

export function matchSpec(model: string | null | undefined): DriveSpec {
  if (!model) return genericSpec
  return specs.find(s => s.modelPattern.test(model)) ?? genericSpec
}

export function resolveTier(rawState: string, spec: DriveSpec): Tier {
  return spec.stateMap[rawState] ?? 'sleep'
}
