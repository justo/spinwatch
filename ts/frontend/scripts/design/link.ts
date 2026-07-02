// Prints the Claude Design share link focused on a specific bundle file, so it
// can be echoed to the user for sign-off BEFORE any code is written against that
// design. pull.ts records the original share URL in design/incoming/.source-url;
// this swaps its ?open_file= for the given path.
//
//   bun run scripts/design/link.ts ui_kits/spinwatch/index.html
//   bun run scripts/design/link.ts badges          # resolves a card key → path
//
// NOTE: Claude Design share links are short-lived. If the printed link 404s,
// regenerate a fresh share link and re-run scripts/design/pull.ts.
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { DESIGN_DIR, findCard } from './manifest.ts'

function sourceUrl(): string | null {
  const f = resolve(DESIGN_DIR, '.source-url')
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : null
}

function main() {
  const arg = process.argv[2]
  if (!arg) {
    console.error('usage: link.ts <bundle-path|card-key>')
    process.exit(1)
  }

  // Accept either a raw bundle path or a card key.
  const path = arg.includes('/') || arg.endsWith('.html') ? arg : (findCard(arg)?.path ?? arg)

  const src = sourceUrl()
  if (!src) {
    console.log(`(no share URL recorded — design/incoming/.source-url missing)`)
    console.log(`focus file: ${path}`)
    console.log(`run: bun run scripts/design/pull.ts '<share-link>' to record it`)
    return
  }
  const u = new URL(src)
  u.searchParams.set('open_file', path)
  console.log(u.toString())
}

main()
