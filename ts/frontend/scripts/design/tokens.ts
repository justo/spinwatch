// Token drift check. The bundle's _ds_manifest.json ships a machine-readable
// table of every design token (name → value); this compares it against the
// --custom-properties declared in src/index.css and prints a drift report.
//
//   bun run scripts/design/tokens.ts        # report, exit 1 if drift
//
// Env: SW_DESIGN_DIR (default ../../design/incoming).
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { readManifest } from './manifest.ts'

const CSS = resolve(process.cwd(), 'src/index.css')

/** Pull `--name: value;` declarations out of the :root block(s). */
function readCssTokens(): Map<string, string> {
  const css = readFileSync(CSS, 'utf8')
  const tokens = new Map<string, string>()
  for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens.set(m[1], norm(m[2]))
  }
  return tokens
}

function norm(v: string): string {
  return v
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ',')
    .trim()
    .toLowerCase()
}

function main() {
  const { tokens } = readManifest()
  const css = readCssTokens()

  const missing: string[] = []
  const mismatch: { name: string; design: string; css: string }[] = []

  for (const t of tokens) {
    const have = css.get(t.name)
    if (have === undefined) {
      missing.push(t.name)
      continue
    }
    if (have !== norm(t.value)) mismatch.push({ name: t.name, design: norm(t.value), css: have })
  }

  console.log(`design:tokens — ${tokens.length} design tokens vs src/index.css`)
  if (missing.length === 0 && mismatch.length === 0) {
    console.log('  ✓ no drift — every design token is present and matching')
    return
  }
  if (missing.length) {
    console.log(`\n  MISSING in index.css (${missing.length}):`)
    for (const n of missing) console.log(`    ${n}`)
  }
  if (mismatch.length) {
    console.log(`\n  MISMATCH (${mismatch.length}):`)
    for (const m of mismatch) {
      console.log(`    ${m.name}`)
      console.log(`      design: ${m.design}`)
      console.log(`      css:    ${m.css}`)
    }
  }
  process.exit(1)
}

main()
