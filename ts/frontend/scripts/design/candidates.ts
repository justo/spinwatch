// Lists the design cards that are safe to implement — i.e. every card in the
// manifest with the archived/"do not use" ones filtered out. Use this before
// touching any component so you never build from an abandoned design file.
//
//   bun run scripts/design/candidates.ts
import { readManifest } from './manifest.ts'

function main() {
  const { cards } = readManifest()
  const active = cards.filter((c) => !c.archived)
  const archived = cards.filter((c) => c.archived)

  const byGroup = new Map<string, typeof active>()
  for (const c of active) {
    const g = byGroup.get(c.group) ?? []
    g.push(c)
    byGroup.set(c.group, g)
  }

  console.log(
    `design:candidates — ${active.length} active card(s) (${archived.length} archived, excluded)\n`,
  )
  for (const [group, list] of byGroup) {
    console.log(`  ${group}`)
    for (const c of list) {
      const vp = c.viewport ? `${c.viewport.width}x${c.viewport.height}` : '—'
      console.log(`    ${c.key.padEnd(20)} ${vp.padStart(9)}  ${c.path}`)
    }
    console.log('')
  }
  if (archived.length) {
    console.log('  EXCLUDED (archived — do not use):')
    for (const c of archived) console.log(`    ${c.key.padEnd(20)} ${c.path}`)
  }
}

main()
