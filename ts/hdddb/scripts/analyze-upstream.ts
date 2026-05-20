// Analyzes the upstream smartmontools drivedb.h.
// Usage: bun scripts/analyze-upstream.ts [path/to/drivedb.h]
// Default path: ../../research/smartmontools-main/drivedb/drivedb.h

import { readFileSync } from 'fs'
import { resolve } from 'path'
import {
  parseUpstreamDb,
  classifyEntry,
  type UpstreamEntry,
  type EntryClass,
  type ClassifiedEntry,
} from './lib/parse-upstream'

const DEFAULT_DRIVEDB_PATH = resolve(
  import.meta.dir,
  '../../../research/smartmontools-main/drivedb/drivedb.h',
)

const dbPath = process.argv[2] ?? DEFAULT_DRIVEDB_PATH

// ─── Load & parse ────────────────────────────────────────────────────────────

const content = readFileSync(dbPath, 'utf8')
const entries = parseUpstreamDb(content)
const classified: ClassifiedEntry[] = entries.map(e => classifyEntry(e))

const hdds   = classified.filter(c => c.class === 'hdd').map(c => c.entry)
const nonHdd = classified.filter(c => c.class !== 'hdd')

// ─── Section 1: Summary counts ───────────────────────────────────────────────

const byClass = new Map<EntryClass, number>()
for (const c of classified) byClass.set(c.class, (byClass.get(c.class) ?? 0) + 1)

console.log('═'.repeat(72))
console.log('SECTION 1 — Summary counts')
console.log('═'.repeat(72))
console.log(`Total entries:   ${entries.length}`)
console.log(`HDD entries:     ${hdds.length}`)
console.log(`Non-HDD entries: ${nonHdd.length}`)
console.log()
console.log('Non-HDD breakdown:')
const classLabels: Record<EntryClass, string> = {
  'hdd':            'HDD (included)',
  'usb':            'USB bridges',
  'ssd-flash-nvme': 'SSD / Flash / NVMe',
  'empty-family':   'Empty modelfamily',
  'special':        'Special (VERSION/DEFAULT/$)',
  'other-excluded': 'Other excluded',
}
for (const [cls, label] of Object.entries(classLabels)) {
  if (cls === 'hdd') continue
  const count = byClass.get(cls as EntryClass) ?? 0
  if (count > 0) console.log(`  ${label.padEnd(32)} ${count}`)
}
console.log()

// ─── Section 2: Regex uniqueness check ───────────────────────────────────────

console.log('═'.repeat(72))
console.log('SECTION 2 — Regex uniqueness check')
console.log('═'.repeat(72))

const regexCount = new Map<string, UpstreamEntry[]>()
for (const e of entries) {
  const existing = regexCount.get(e.modelregexp) ?? []
  existing.push(e)
  regexCount.set(e.modelregexp, existing)
}

const duplicates = [...regexCount.entries()].filter(([, es]) => es.length > 1)
if (duplicates.length === 0) {
  console.log('All modelregexp values are unique ✓')
} else {
  console.log(`${duplicates.length} modelregexp values appear in multiple entries:`)
  for (const [re, es] of duplicates) {
    console.log(`  regexp: ${re}`)
    for (const e of es) {
      const fw = e.firmwareregexp ? ` [firmware: ${e.firmwareregexp}]` : ''
      console.log(`    family: ${e.modelfamily}${fw}`)
    }
  }
}

const firmwareNarrowed = entries.filter(e => e.firmwareregexp !== '')
console.log()
console.log(`Entries with non-empty firmwareregexp: ${firmwareNarrowed.length}`)
console.log('  (These share a modelregexp with at least one other entry; firmware')
console.log('   narrows the match. Require attention when populating hdddb.yaml.)')
console.log()

// ─── Section 3: HDD entries list ─────────────────────────────────────────────

console.log('═'.repeat(72))
console.log('SECTION 3 — HDD entries (sorted by modelfamily)')
console.log('═'.repeat(72))

const sortedHdds = [...hdds].sort((a, b) => a.modelfamily.localeCompare(b.modelfamily))
for (const e of sortedHdds) {
  const slug = slugify(e.modelfamily)
  console.log(`[${slug}] ${e.modelfamily}`)
  console.log(`  match: ${e.modelregexp}`)
  if (e.firmwareregexp) console.log(`  firmware: ${e.firmwareregexp}`)
  if (e.warningmsg)     console.log(`  warning: ${e.warningmsg}`)
}
console.log()

// ─── Section 4: Non-HDD entries list ─────────────────────────────────────────

console.log('═'.repeat(72))
console.log('SECTION 4 — Non-HDD entries (grouped by exclusion reason)')
console.log('═'.repeat(72))

const nonHddByClass = new Map<EntryClass, ClassifiedEntry[]>()
for (const c of nonHdd) {
  const arr = nonHddByClass.get(c.class) ?? []
  arr.push(c)
  nonHddByClass.set(c.class, arr)
}

const nonHddClassOrder: EntryClass[] = ['special', 'usb', 'ssd-flash-nvme', 'empty-family', 'other-excluded']
for (const cls of nonHddClassOrder) {
  const items = nonHddByClass.get(cls)
  if (!items?.length) continue
  console.log(`\n-- ${classLabels[cls]} (${items.length}) --`)
  for (const c of items) {
    const slug = c.entry.modelfamily ? slugify(c.entry.modelfamily) : '(empty)'
    const label = c.entry.modelfamily || '(empty)'
    console.log(`[${slug}] ${label}`)
    console.log(`  match: ${c.entry.modelregexp}`)
    if (c.excludeReason) console.log(`  reason: ${c.excludeReason}`)
  }
}
console.log()

// ─── Section 5: SMART attribute analysis ─────────────────────────────────────

console.log('═'.repeat(72))
console.log('SECTION 5 — SMART attribute analysis (HDD entries only)')
console.log('═'.repeat(72))
console.log('SpinWatch currently uses: model_name, serial_number, power_mode.name')
console.log('Planned (issue #7): Load_Cycle_Count (attr 193)')
console.log()

// Parse -v N,format,name[,...] from presets
interface AttrOverride {
  num: number
  format: string
  name: string
  rest: string
  family: string
}

interface FirmwareFix {
  fix: string
  family: string
}

const attrOverrides: AttrOverride[] = []
const firmwareFixes: FirmwareFix[] = []

const vFlag = /-v\s+(\d+),([^,\s]+),([^,\s]+)(?:,([^\s]*))?/g
const fFlag = /-F\s+(\S+)/g

for (const e of hdds) {
  // Parse -v flags
  vFlag.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = vFlag.exec(e.presets)) !== null) {
    attrOverrides.push({
      num:    parseInt(m[1] ?? '0', 10),
      format: m[2] ?? '',
      name:   m[3] ?? '',
      rest:   m[4] ?? '',
      family: e.modelfamily,
    })
  }
  // Parse -F flags
  fFlag.lastIndex = 0
  while ((m = fFlag.exec(e.presets)) !== null) {
    firmwareFixes.push({ fix: m[1] ?? '', family: e.modelfamily })
  }
}

function reportAttr(num: number, label: string, defaultFormat?: string) {
  const overrides = attrOverrides.filter(a => a.num === num)
  if (overrides.length === 0) {
    console.log(`Attr ${num} (${label}): no HDD entries override this attribute`)
    return
  }
  const nonDefault = defaultFormat
    ? overrides.filter(o => o.format !== defaultFormat)
    : overrides
  console.log(`Attr ${num} (${label}): ${overrides.length} override(s)${defaultFormat ? `, ${nonDefault.length} non-default format` : ''}`)
  for (const o of overrides) {
    const tag = (defaultFormat && o.format !== defaultFormat) ? ' [NON-DEFAULT]' : ''
    console.log(`  ${o.family}${tag}`)
    console.log(`    format=${o.format} name=${o.name}${o.rest ? ' rest=' + o.rest : ''}`)
  }
}

reportAttr(193, 'Load_Cycle_Count', 'raw48')
console.log()
reportAttr(9, 'Power_On_Hours', 'raw24(raw8)')
console.log()
reportAttr(190, 'Airflow_Temperature / temp', 'tempminmax')
console.log()
reportAttr(194, 'Temperature_Celsius', 'tempminmax')
console.log()

// Firmware bug fixes
console.log(`-F firmware bug fixes in HDD entries: ${firmwareFixes.length}`)
const fixTypes = new Map<string, string[]>()
for (const f of firmwareFixes) {
  const arr = fixTypes.get(f.fix) ?? []
  arr.push(f.family)
  fixTypes.set(f.fix, arr)
}
for (const [fix, families] of [...fixTypes.entries()].sort()) {
  console.log(`  ${fix} (${families.length} entries)`)
  for (const fam of families) console.log(`    ${fam}`)
}
console.log()

// Power-state-adjacent attributes (non-standard formats)
const powerAdjacentNums = new Set([1, 4, 9, 12, 192, 193])
const nonStandardPower = attrOverrides.filter(a => powerAdjacentNums.has(a.num))
console.log(`Non-standard format for power-state-adjacent attributes (1,4,9,12,192,193): ${nonStandardPower.length}`)
for (const o of nonStandardPower) {
  console.log(`  attr ${o.num} ${o.name} — ${o.family} — format=${o.format}`)
}
console.log()

// ─── Section 6: Firmware regexp impact ───────────────────────────────────────

console.log('═'.repeat(72))
console.log('SECTION 6 — Firmware regexp impact (HDD entries only)')
console.log('═'.repeat(72))

const hddWithFirmware = hdds.filter(e => e.firmwareregexp !== '')
console.log(`HDD entries with non-empty firmwareregexp: ${hddWithFirmware.length}`)
if (hddWithFirmware.length === 0) {
  console.log('None — all HDD match fields are unambiguous without firmware narrowing.')
} else {
  console.log('These require attention when populating hdddb.yaml (single modelregexp')
  console.log('may match multiple firmware variants with different attribute mappings):')
  for (const e of hddWithFirmware) {
    console.log(`  ${e.modelfamily}`)
    console.log(`    match:    ${e.modelregexp}`)
    console.log(`    firmware: ${e.firmwareregexp}`)
  }
}
console.log()

// ─── Helpers ─────────────────────────────────────────────────────────────────

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}
