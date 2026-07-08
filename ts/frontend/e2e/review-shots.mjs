// Re-runnable full-width capture of the timeline preview cards for human review.
// Unlike the e2e baselines (clipped to a fixed viewport), this screenshots each
// card's `data-shot` ELEMENT in full, so the whole panel — right-edge stats, zoom
// dropdown, etc. — is visible. Output → e2e/review/<card>.png.
//
//   bun run dev            # in another shell (or let this script start one)
//   node e2e/review-shots.mjs [card ...]
//
// Defaults to the pool cards. Set SW_APP_URL to point at an already-running dev
// server; otherwise this starts `bun run dev` itself.
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveChromium } from './browser.ts';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'review');
const cards = process.argv.slice(2);
const CARDS = cards.length ? cards : ['pool-collapsed', 'pool-expanded'];

const URL = process.env.SW_APP_URL || 'http://localhost:5173';

async function waitForServer(url, ms = 30000) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		try {
			if ((await fetch(url)).ok) return true;
		} catch {}
		await new Promise(r => setTimeout(r, 300));
	}
	return false;
}

let server;
if (!process.env.SW_APP_URL) {
	server = spawn('bun', ['run', 'dev'], { cwd: join(here, '..'), stdio: 'ignore' });
	if (!(await waitForServer(URL))) {
		console.error('dev server did not come up');
		process.exit(1);
	}
}

mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2 });

// Stub auth so /preview mounts without a backend (origin-anchored so it can't
// shadow Vite source modules under /src/api).
await page.route(/\/api\/auth\/status$/, r =>
	r.fulfill({
		status: 200,
		contentType: 'application/json',
		body: JSON.stringify({ enabled: false, authenticated: false, user: null }),
	}),
);
await page.route(/^http:\/\/localhost:5173\/api\//, r =>
	r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
);

await page.goto(`${URL}/preview`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('[data-shot]');

for (const card of CARDS) {
	const el = page.locator(`[data-shot="${card}"]`);
	await el.scrollIntoViewIfNeeded();
	await el.screenshot({ path: join(outDir, `${card}.png`) });
	console.log(`wrote review/${card}.png`);

	// Also capture a hovered frame (crosshair + bottom time label) over the track
	// surface, ~25% in from the left so the label lands on an earlier day.
	const surface = el.locator('[data-testid="scroll-layer"]').first();
	if (await surface.count()) {
		const box = await surface.boundingBox();
		if (box) {
			await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.7);
			await page.waitForTimeout(120);
			await el.screenshot({ path: join(outDir, `${card}-hover.png`) });
			console.log(`wrote review/${card}-hover.png`);
			await page.mouse.move(box.x - 40, box.y); // un-hover for the next card
		}
	}
}

await browser.close();
if (server) server.kill();
