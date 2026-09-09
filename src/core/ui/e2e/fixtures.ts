import { test as base, expect, type Page } from '@playwright/test';

// Console errors that are benign in the no-backend preview context: the app's SSE
// stream and /api calls have nothing to talk to, and we stub /api below.
const IGNORE = [/EventSource/i, /text\/event-stream/i, /Failed to load resource/i, /\/api\//i];

// `consoleErrors` collects only *real* page errors (app bugs). It does NOT own the
// auth stub — that lives in gotoPreview so it applies to every test, even ones that
// don't request this fixture (Playwright only instantiates requested fixtures).
export const test = base.extend<{ consoleErrors: string[] }>({
	consoleErrors: async ({ page }, use) => {
		const errors: string[] = [];
		page.on('pageerror', e => errors.push('pageerror: ' + e.message));
		page.on('console', m => {
			if (m.type() !== 'error') return;
			const t = m.text();
			if (!IGNORE.some(re => re.test(t))) errors.push('console.error: ' + t);
		});
		await use(errors);
	},
});

export { expect };

// The /preview route lives behind the auth gate; with no backend it would drop
// to Login. Stub the status check as a signed-in session so the app mounts, and
// short-circuit every other API call. Anchor the catch-all to the ORIGIN so it
// cannot shadow Vite source modules like /src/api/index.ts (a **/api/** glob
// would), and register it FIRST: Playwright matches the most recently added
// route, so the status stub has to come last or the catch-all answers it with
// `[]`, which reads as `setup_required: undefined` and lands on the login form.
export async function stubAuth(page: Page) {
	await page.route(/^http:\/\/localhost:5173\/api\//, r =>
		r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
	);
	await page.route(/\/api\/auth\/status$/, r =>
		r.fulfill({
			status: 200,
			contentType: 'application/json',
			body: JSON.stringify({ setup_required: false, authenticated: true, user: 'preview' }),
		}),
	);
}

// Navigate to the gallery and wait for the cards to exist.
export async function gotoPreview(page: Page) {
	await stubAuth(page);
	await page.goto('/preview', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('[data-shot]');
}

// All card keys currently rendered in the gallery.
export function cardKeys(page: Page) {
	return page.$$eval('[data-shot]', els => els.map(e => e.getAttribute('data-shot')!));
}
