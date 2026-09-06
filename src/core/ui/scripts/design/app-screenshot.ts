// General app-screenshot utility for validating UI changes. Points a headless
// Chromium at a *running* dev server and captures a full-page PNG per route.
// Server lifecycle (seed DB, start web + vite) is the caller's job — see the
// `screenshot-app` skill. For the design → code comparison loop use
// screenshots.ts instead; this one just shoots the live app.
//
//   bun run scripts/design/app-screenshot.ts / /drives /timeline   # (from src/core/ui)
//
// Env:
//   SW_APP_URL     base URL of the running app (default http://localhost:5173)
//   SW_SHOT_DIR    output directory (default ./design/screenshots/app)
//   SW_CHROMIUM    override the Chromium binary
//   SW_SHOT_WIDTH  viewport width (default 1440); the slug carries it, so shots
//                  at several widths can share one output directory
//   SW_SHOT_HEIGHT viewport height (default 1024)
//   SW_SHOT_FULL   1 to capture the full scroll height rather than the viewport
//   SW_LOGIN       "user:password" to sign in first (auth is mandatory — #243);
//                  defaults to the demo account seed-demo.ts creates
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

const WIDTH = Number(process.env.SW_SHOT_WIDTH ?? 1440) || 1440;
const HEIGHT = Number(process.env.SW_SHOT_HEIGHT ?? 1024) || 1024;
const FULL_PAGE = process.env.SW_SHOT_FULL === '1';

const slug = (route: string) => `${route === '/' ? 'index' : route.replace(/^\//, '').replace(/\//g, '-')}-${WIDTH}w`;

mkdirSync(OUT_DIR, { recursive: true });
const browser = await chromium.launch({ executablePath: resolveBrowser() });
// 1x by default. These shots exist to show a reviewer — or the agent that took
// them — that a change renders; 2x quadruples the bytes for no added legibility
// on a normal display, and they get read and sent, not archived. Set
// SW_SHOT_SCALE=2 when a detail genuinely needs the extra pixels.
const SCALE = Number(process.env.SW_SHOT_SCALE ?? 1) || 1;
const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: SCALE });

// Auth is mandatory (#243), so a shot of anything but the login page needs a
// session first. The fetch runs *in the page* rather than through
// page.request so the browser stores the cookie the way a real login does.
// Failure is not fatal: the login page is itself a valid target.
const [user, password] = (process.env.SW_LOGIN ?? 'admin:spinwatch').split(':');
await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
const signedIn = await page.evaluate(
	async ([username, pass]) =>
		(
			await fetch('/api/auth/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username, password: pass }),
			})
		).status,
	[user, password],
);
if (signedIn !== 200) console.warn(`sign-in returned ${signedIn} — shooting whatever the app serves unauthenticated`);

const written: string[] = [];
for (const route of routes) {
	const url = `${APP_URL}${route.startsWith('/') ? route : '/' + route}`;
	await page.goto(url, { waitUntil: 'networkidle' });
	await page.waitForTimeout(800); // let async fetches (state/alerts/SSE) settle
	const out = join(OUT_DIR, `${slug(route)}.png`);
	await page.screenshot({ path: out, fullPage: FULL_PAGE });
	written.push(out);
	console.log(`shot ${route} -> ${out}`);
}

await browser.close();
console.log(`\n${written.length} screenshot(s) at ${WIDTH}x${HEIGHT} in ${OUT_DIR}`);
