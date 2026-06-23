import { defineConfig } from '@playwright/test'
import { resolveChromium } from './e2e/browser'

// Browser-driven checks against the dev server's /preview gallery: every component
// renders in isolation with seeded fixtures, so we can assert the things happy-dom
// can't — real layout, IntersectionObserver virtualization, pointer drag, and
// pixels (visual baselines). Complements the vitest suite; it does not replace it.
//
//   bun run test:e2e            # run
//   bun run test:e2e:update     # refresh visual baselines
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.pw.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'line' : 'list',
  // Linux-only baselines (CI + WSL dev are both linux); kept out of the per-test
  // *-snapshots dirs so they live in one reviewable folder.
  snapshotPathTemplate: '{testDir}/__screenshots__/{platform}/{arg}{ext}',
  expect: {
    toHaveScreenshot: { maxDiffPixelRatio: 0.02 },
  },
  use: {
    baseURL: 'http://localhost:5173',
    viewport: { width: 1000, height: 900 },
    trace: 'on-first-retry',
    // Resolve a baked/cached Chromium instead of a `playwright install` download.
    launchOptions: { executablePath: resolveChromium(), args: ['--no-sandbox'] },
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'bun run dev',
    url: 'http://localhost:5173',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
})
