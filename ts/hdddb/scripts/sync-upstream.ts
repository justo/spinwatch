// Syncs new HDD entries from upstream drivedb.h into data/hdddb.yaml.
// Usage: bun scripts/sync-upstream.ts [--drivedb-path <path>] [--dry-run]

import { readFileSync, writeFileSync } from 'fs'
import { resolve } from 'path'
import { stringify, parse } from 'yaml'
import { parseUpstreamDb, isHdd } from './lib/parse-upstream'

const DEFAULT_DRIVEDB_PATH = resolve(
  import.meta.dir,
  '../../../research/smartmontools-main/drivedb/drivedb.h',
)
const HDDDB_PATH = resolve(import.meta.dir, '../data/hdddb.yaml')

// ─── Parse args ──────────────────────────────────────────────────────────────

let drivedbPath = DEFAULT_DRIVEDB_PATH
let dryRun = false

const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--drivedb-path' && args[i + 1] !== undefined) {
    drivedbPath = args[++i] ?? drivedbPath
  } else if (args[i] === '--dry-run') {
    dryRun = true
  }
}

// ─── Load upstream ───────────────────────────────────────────────────────────

const upstreamContent = readFileSync(drivedbPath, 'utf8')
const upstreamEntries = parseUpstreamDb(upstreamContent).filter(isHdd)

// ─── Load existing YAML ───────────────────────────────────────────────────────

type HdddbEntry = Record<string, unknown>

const yamlContent = readFileSync(HDDDB_PATH, 'utf8')
const existingEntries = parse(yamlContent) as HdddbEntry[]

// Build set of existing match regexes — match is the unique key
const existingMatches = new Set(existingEntries.map((e) => e.match as string))

// ─── Find new entries ─────────────────────────────────────────────────────────

const newStubs: HdddbEntry[] = []
let alreadyPresent = 0

for (const upstream of upstreamEntries) {
  if (existingMatches.has(upstream.modelregexp)) {
    alreadyPresent++
    continue
  }

  newStubs.push({
    name: upstream.modelfamily,
    match: upstream.modelregexp,
  })
}

// ─── Build updated YAML ───────────────────────────────────────────────────────

// Maintain invariant: generic must be last.
// Find the generic entry and all others.
const genericIdx = existingEntries.findIndex((e) => e.id === 'generic')
let updatedEntries: HdddbEntry[]

if (genericIdx !== -1) {
  const genericEntry = existingEntries[genericIdx]!
  const beforeGeneric = existingEntries.filter((_e, i) => i !== genericIdx)
  updatedEntries = [...beforeGeneric, ...newStubs, genericEntry]
} else {
  updatedEntries = [...existingEntries, ...newStubs]
}

// ─── Report ───────────────────────────────────────────────────────────────────

console.log(`Upstream HDD entries:     ${upstreamEntries.length}`)
console.log(`Already in hdddb.yaml:    ${alreadyPresent}`)
console.log(`New stubs to add:         ${newStubs.length}`)
console.log()

if (newStubs.length > 0) {
  console.log('New stubs:')
  for (const stub of newStubs) {
    console.log(`  [${stub.id}] ${stub.name}`)
    console.log(`    match: ${stub.match}`)
  }
  console.log()
}

if (dryRun) {
  console.log('--dry-run: no changes written.')
} else {
  writeFileSync(HDDDB_PATH, stringify(updatedEntries, { lineWidth: 0 }))
  console.log(`Wrote ${updatedEntries.length} entries → ${HDDDB_PATH}`)
}
