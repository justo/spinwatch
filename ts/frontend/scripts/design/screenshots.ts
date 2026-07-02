// Screenshot harness for the design → code loop. For a given component card it
// captures the DESIGN side (the bundle's own preview/*.html, rendered from
// file://) and the APP side (our React component, rendered in isolation at
// /preview), both at the card's manifest viewport, into design/screenshots/<key>/.
// The agent then reads design.png next to app.png and edits until they match.
//
//   bun run scripts/design/screenshots.ts <card> [--mode component|fixtures|live]
//   bun run scripts/design/screenshots.ts --all
//
// Modes:
//   component (default) — app component rendered standalone at /preview, no backend
//   fixtures            — full screen at its route with /api stubbed from fixtures/
//   live                — full screen at its route against a real dev server
//
// Env: SW_APP_URL (default http://localhost:5173), SW_DESIGN_DIR, SW_SCREENSHOTS_DIR.
import { chromium, type Browser, type Page } from 'playwright'
import { mkdirSync, readdirSync } from 'node:fs'
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve, join } from 'node:path'
import { DESIGN_DIR, SCREENSHOTS_DIR, activeCards, findCard, type Card } from './manifest.ts'

const APP_URL = (process.env.SW_APP_URL ?? 'http://localhost:5173').replace(/\/$/, '')
const DEFAULT_VP = { width: 1200, height: 800 }

// Use whatever Chromium the environment already provides — we never rely on
// `playwright install` (the CDN is blocked in cloud, and the cloud image bakes a
// browser at PLAYWRIGHT_BROWSERS_PATH). Resolve, newest-build-first, so version
// drift between the playwright npm driver and the baked browser doesn't matter.
function resolveBrowser(): string | undefined {
  if (process.env.SW_CHROMIUM && existsSync(process.env.SW_CHROMIUM)) return process.env.SW_CHROMIUM
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers'
  if (existsSync(join(root, 'chromium'))) return join(root, 'chromium') // platform symlink
  if (existsSync(root)) {
    const builds = readdirSync(root)
      .filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    for (const d of builds) {
      for (const bin of [`${d}/chrome-linux/chrome`, `${d}/chrome-linux/headless_shell`]) {
        if (existsSync(join(root, bin))) return join(root, bin)
      }
    }
  }
  for (const sys of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (existsSync(sys)) return sys
  }
  return undefined // fall back to playwright's own resolution
}

// Component cards map to a screen route for fixtures/live page mode.
const SCREEN_ROUTE: Record<string, string> = {
  card: '/',
  graph: '/',
  alerts: '/',
  badges: '/',
  table: '/drives',
  timeline: '/timeline',
}

type Mode = 'component' | 'fixtures' | 'live'

function parseArgs() {
  const args = process.argv.slice(2)
  let mode: Mode = 'component'
  let all = false
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--all') all = true
    else if (a === '--mode') mode = args[++i] as Mode
    else if (a.startsWith('--mode=')) mode = a.slice(7) as Mode
    else positional.push(a)
  }
  return { mode, all, key: positional[0] }
}

async function shotDesign(page: Page, card: Card, outDir: string) {
  const file = resolve(DESIGN_DIR, card.path)
  if (!existsSync(file)) {
    console.warn(`  · design page missing: ${card.path} (run scripts/design/pull.ts?)`)
    return
  }
  await page.setViewportSize(card.viewport ?? DEFAULT_VP)
  await page.goto(pathToFileURL(file).href, { waitUntil: 'networkidle' })
  await page.evaluate(
    () => (document as Document & { fonts: { ready: Promise<unknown> } }).fonts.ready,
  )
  await page.screenshot({ path: join(outDir, 'design.png') })
}

async function shotApp(page: Page, card: Card, outDir: string, mode: Mode) {
  if (mode === 'component') {
    await page.setViewportSize({ width: 1400, height: 1000 })
    await page.goto(`${APP_URL}/preview`, { waitUntil: 'networkidle' })
    const el = page.locator(`[data-shot="${card.key}"]`)
    if ((await el.count()) === 0) {
      console.warn(`  · no [data-shot="${card.key}"] in /preview registry — skipping app side`)
      return
    }
    await el.first().scrollIntoViewIfNeeded()
    await el.first().screenshot({ path: join(outDir, 'app.png') })
    return
  }
  // fixtures / live: full screen at its route
  const route = SCREEN_ROUTE[card.key] ?? '/'
  if (mode === 'fixtures') {
    const fx = resolve(process.cwd(), 'scripts/design/fixtures', `${card.key}.json`)
    if (existsSync(fx)) {
      const body = readFileSync(fx, 'utf8')
      await page.route('**/api/**', (r) => r.fulfill({ contentType: 'application/json', body }))
    }
  }
  await page.setViewportSize(card.viewport ?? DEFAULT_VP)
  await page.goto(`${APP_URL}${route}`, { waitUntil: 'networkidle' })
  await page.screenshot({ path: join(outDir, 'app.png'), fullPage: true })
}

async function captureCard(browser: Browser, card: Card, mode: Mode) {
  const outDir = join(SCREENSHOTS_DIR, card.key)
  mkdirSync(outDir, { recursive: true })
  const page = await browser.newPage()
  try {
    await shotDesign(page, card, outDir)
    await shotApp(page, card, outDir, mode)
    console.log(`  ✓ ${card.key.padEnd(18)} → design/screenshots/${card.key}/`)
  } finally {
    await page.close()
  }
}

async function main() {
  const { mode, all, key } = parseArgs()
  let cards: Card[]
  if (all) {
    cards = activeCards().filter((c) => c.group === 'Components')
  } else if (key) {
    const c = findCard(key)
    if (!c) {
      console.error(`no card "${key}". Try: bun run scripts/design/candidates.ts`)
      process.exit(1)
    }
    cards = [c]
  } else {
    console.error('usage: screenshots.ts <card> [--mode component|fixtures|live] | --all')
    process.exit(1)
  }

  const executablePath = resolveBrowser()
  console.log(`design:screenshots — mode=${mode}, app=${APP_URL}, ${cards.length} card(s)`)
  console.log(`  browser: ${executablePath ?? '(playwright default)'}`)
  const browser = await chromium.launch({ executablePath })
  try {
    for (const c of cards) await captureCard(browser, c, mode)
  } finally {
    await browser.close()
  }
  console.log(`done → ${SCREENSHOTS_DIR}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
