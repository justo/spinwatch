// General app-screenshot utility for validating UI changes. Points a headless
// Chromium at a *running* dev server and captures a full-page PNG per route.
// Server lifecycle (seed DB, start web + vite) is the caller's job — see the
// `screenshot-app` skill. For the design → code comparison loop use
// screenshots.ts instead; this one just shoots the live app.
//
//   bun run scripts/design/app-screenshot.ts / /drives /timeline   # (from src/core/ui)
//
// Env:
//   SW_APP_URL   base URL of the running app (default http://localhost:5173)
//   SW_SHOT_DIR  output directory (default ./design/screenshots/app)
//   SW_CHROMIUM  override the Chromium binary
import { chromium } from 'playwright';
import { existsSync, readdirSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';

const APP_URL = (process.env.SW_APP_URL ?? 'http://localhost:5173').replace(/\/$/, '');
const OUT_DIR = resolve(process.env.SW_SHOT_DIR ?? './design/screenshots/app');
const routes = process.argv.slice(2);

if (routes.length === 0) {
	console.error('usage: app-screenshot.ts <route> [route...]   (e.g. / /drives)');
	process.exit(1);
}

// Reuse whatever Chromium the environment provides; never `playwright install`
// (blocked in cloud). Newest build first so driver/browser drift doesn't matter.
function resolveBrowser(): string | undefined {
	if (process.env.SW_CHROMIUM && existsSync(process.env.SW_CHROMIUM)) return process.env.SW_CHROMIUM;
	const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
	if (existsSync(join(root, 'chromium'))) return join(root, 'chromium');
	if (existsSync(root)) {
		const builds = readdirSync(root)
			.filter(d => /^chromium(_headless_shell)?-\d+$/.test(d))
			.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
		for (const d of builds)
			for (const bin of [`${d}/chrome-linux/chrome`, `${d}/chrome-linux/headless_shell`])
				if (existsSync(join(root, bin))) return join(root, bin);
	}
	return undefined; // fall back to Playwright's own resolution
}

const slug = (route: string) => (route === '/' ? 'index' : route.replace(/^\//, '').replace(/\//g, '-'));

mkdirSync(OUT_DIR, { recursive: true });
const browser = await chromium.launch({ executablePath: resolveBrowser() });
// 1x by default. These shots exist to show a reviewer that a change renders,
// and they get committed to a private repo so PR bodies can embed them — at 2x
// that is ~250-550 KB per image for no added legibility on a normal display.
// Set SW_SHOT_SCALE=2 when a detail genuinely needs the extra pixels.
const SCALE = Number(process.env.SW_SHOT_SCALE ?? 1) || 1;
const page = await browser.newPage({ viewport: { width: 1440, height: 1024 }, deviceScaleFactor: SCALE });

const written: string[] = [];
for (const route of routes) {
	const url = `${APP_URL}${route.startsWith('/') ? route : '/' + route}`;
	await page.goto(url, { waitUntil: 'networkidle' });
	await page.waitForTimeout(800); // let async fetches (state/alerts/SSE) settle
	const out = join(OUT_DIR, `${slug(route)}.png`);
	await page.screenshot({ path: out, fullPage: false });
	written.push(out);
	console.log(`shot ${route} -> ${out}`);
}

await browser.close();
console.log(`\n${written.length} screenshot(s) in ${OUT_DIR}`);
