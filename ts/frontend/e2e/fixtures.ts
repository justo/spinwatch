import { test as base, expect, type Page } from '@playwright/test'

// Console errors that are benign in the no-backend preview context: the app's SSE
// stream and /api calls have nothing to talk to, and we stub /api below.
const IGNORE = [/EventSource/i, /text\/event-stream/i, /Failed to load resource/i, /\/api\//i]

// `consoleErrors` collects only *real* page errors (app bugs). It does NOT own the
// auth stub — that lives in gotoPreview so it applies to every test, even ones that
// don't request this fixture (Playwright only instantiates requested fixtures).
export const test = base.extend<{ consoleErrors: string[] }>({
  consoleErrors: async ({ page }, use) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() !== 'error') return
      const t = m.text()
      if (!IGNORE.some((re) => re.test(t))) errors.push('console.error: ' + t)
    })
    await use(errors)
  },
})

export { expect }

// The /preview route lives behind the auth gate; with no backend it would drop to
// Login. Stub the status check as "auth disabled" so the app mounts, and short-
// circuit real API calls. Anchor the catch-all to the ORIGIN so it can't shadow
// Vite source modules like /src/api/index.ts (a **/api/** glob would).
async function stubAuth(page: Page) {
  await page.route(/\/api\/auth\/status$/, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false, authenticated: false, user: null }) }))
  await page.route(/^http:\/\/localhost:5173\/api\//, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }))
}

// Navigate to the gallery and wait for the cards to exist.
export async function gotoPreview(page: Page) {
  await stubAuth(page)
  await page.goto('/preview', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('[data-shot]')
}

// All card keys currently rendered in the gallery.
export function cardKeys(page: Page) {
  return page.$$eval('[data-shot]', (els) => els.map((e) => e.getAttribute('data-shot')!))
}
