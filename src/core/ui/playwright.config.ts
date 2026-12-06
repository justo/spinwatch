import { defineConfig } from '@playwright/test';
import { resolveChromium } from './e2e/browser';

// Browser-driven checks against the dev server's /preview gallery: every component
// renders in isolation with seeded fixtures, so we can assert the things happy-dom
// can't — real layout, IntersectionObserver virtualization and pointer drag.
// Complements the vitest suite; it does not replace it.
//
// Pixel/visual-baseline comparison used to live here and was removed on purpose —
// see the note at the top of `e2e/preview-smoke.pw.ts` before reintroducing it.
//
//   bun run test:e2e            # run
export default defineConfig({
	testDir: './e2e',
	testMatch: '**/*.pw.ts',
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: 0,
	reporter: process.env.CI ? 'line' : 'list',
	use: {
		baseURL: 'http://localhost:5173',
		viewport: { width: 1000, height: 900 },
		trace: process.env.CI ? 'retain-on-failure' : 'off',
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
});
