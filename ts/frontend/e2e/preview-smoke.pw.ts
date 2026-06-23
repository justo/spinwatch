import { test, expect, gotoPreview, cardKeys } from './fixtures'

// 30-panel stress card is intentionally non-deterministic (which panels virtualize
// in depends on scroll/timing) and huge — covered by behavior assertions instead.
const NO_VISUAL = new Set(['drive-timeline-stress'])

test('every preview card mounts with no app errors', async ({ page, consoleErrors }) => {
  await gotoPreview(page)
  const keys = await cardKeys(page)
  expect(keys.length).toBeGreaterThan(0)
  // Scroll the whole gallery so lazy/virtualized cards mount, then settle.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await page.waitForTimeout(800)
  expect(consoleErrors, consoleErrors.join('\n')).toEqual([])
})

test('preview cards match their visual baselines', async ({ page }) => {
  await gotoPreview(page)
  for (const key of await cardKeys(page)) {
    if (NO_VISUAL.has(key)) continue
    const card = page.locator(`[data-shot="${key}"]`)
    await card.scrollIntoViewIfNeeded()
    await page.waitForTimeout(400) // let virtualized panels mount before the shot
    await expect(card).toHaveScreenshot(`${key}.png`, { animations: 'disabled' })
  }
})
