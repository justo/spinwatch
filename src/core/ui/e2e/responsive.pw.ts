import { test, expect, stubAuth } from './fixtures';
import type { Page } from '@playwright/test';

// Layout at phone and tablet widths: happy-dom has no box model and evaluates no
// media query, so the whole responsive ladder is invisible to vitest.

const WIDTHS = [
	{ name: '320 (small phone)', width: 320, height: 700 },
	{ name: '390 (phone)', width: 390, height: 780 },
	{ name: '768 (tablet)', width: 768, height: 900 },
];

const ROUTES = ['/', '/drives', '/timeline', '/events', '/settings', '/system', '/probe/logs'];

const DISKS = [
	{
		id: 1,
		device: '/dev/sdz',
		label: 'demo-1',
		serial: 'SERIAL123',
		model: 'MODEL-A',
		pool: 'mypool',
		current_tier: 'sleep',
		wake_count_today: 3,
		vdev_state: null,
		vdev_note: null,
		vdev_read: null,
		vdev_write: null,
		vdev_cksum: null,
	},
];

const EVENTS = [
	{
		id: 1,
		woken_at: Date.UTC(2026, 4, 31, 14, 0),
		disks: [{ id: 1, device: '/dev/sdz', label: 'demo-1' }],
		waker_process: 'some-daemon',
		container_name: null,
		compose_project: null,
		compose_service: null,
		container_id: null,
		pool: 'mypool',
		attribution_confidence: 'high',
		attribution_source: 'file',
		identity_id: null,
	},
];

// Enough rows for the tables to render; everything else stays the empty stub.
// The digest needs its real shape rather than the catch-all's `[]` — the card
// reads into it unguarded, and the dashboard white-screens on the difference.
async function stubData(page: Page) {
	await stubAuth(page);
	await page.route(/\/api\/disks$/, r => r.fulfill({ json: DISKS }));
	await page.route(/\/api\/events(\?|$)/, r => r.fulfill({ json: EVENTS }));
	await page.route(/\/api\/alerts/, r => r.fulfill({ json: { alerts: [], unacked: 0, total: 0 } }));
	await page.route(/\/api\/config$/, r => r.fulfill({ json: {} }));
	await page.route(/\/api\/knowledge\/digest$/, r => r.fulfill({ json: { empty: true } }));
}

// `.sw-main` is overflow:hidden, so content wider than the shell is cropped
// rather than growing the document — measure the scrolling column too.
async function overflow(page: Page) {
	return page.evaluate(() => {
		const doc = document.documentElement;
		const content = document.querySelector('.sw-content');
		return {
			doc: doc.scrollWidth - doc.clientWidth,
			content: content ? content.scrollWidth - content.clientWidth : 0,
		};
	});
}

for (const vp of WIDTHS) {
	test(`no sideways scroll at ${vp.name}`, async ({ page }) => {
		// Seven full page loads through the dev server's on-demand transforms; the
		// 30s default is a budget for one.
		test.slow();
		await page.setViewportSize({ width: vp.width, height: vp.height });
		await stubData(page);
		for (const route of ROUTES) {
			await page.goto(route, { waitUntil: 'domcontentloaded' });
			await page.waitForSelector('.sw-content');
			const o = await overflow(page);
			expect(o.doc, `${route} scrolls the document sideways`).toBeLessThanOrEqual(1);
			expect(o.content, `${route} overflows the content column`).toBeLessThanOrEqual(1);
		}
	});
}

test('dense tables stack into labelled cards on a phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 780 });
	await stubData(page);
	await page.goto('/drives', { waitUntil: 'domcontentloaded' });
	const cell = page.locator('.sw-table--stack td[data-label="Model"]').first();
	await expect(cell).toBeVisible();
	// The header row is what the per-cell data-label replaces.
	await expect(page.locator('.sw-table--stack thead')).toBeHidden();
	expect(await cell.evaluate(el => getComputedStyle(el, '::before').content)).toContain('Model');
	// A stacked row is a block, not a table row: that is what lets it wrap.
	expect(await cell.evaluate(el => getComputedStyle(el.parentElement!).display)).toBe('block');
});

test('the nav drawer stays out of the tab order until it is opened', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 780 });
	await stubData(page);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const nav = page.locator('#sw-nav');
	const button = page.locator('.sw-menu-btn');

	await expect(nav).toHaveAttribute('inert', '');
	await expect(button).toHaveAttribute('aria-expanded', 'false');

	await button.click();
	await expect(nav).not.toHaveAttribute('inert', '');
	await expect(button).toHaveAttribute('aria-expanded', 'true');
	// The page behind the scrim must not scroll under it.
	expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');

	await page.keyboard.press('Escape');
	await expect(button).toHaveAttribute('aria-expanded', 'false');
	expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
});

test('growing past the drawer breakpoint docks the sidebar again', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 780 });
	await stubData(page);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await page.locator('.sw-menu-btn').click();
	await expect(page.locator('.sw-scrim')).toBeVisible();

	await page.setViewportSize({ width: 1200, height: 780 });
	await expect(page.locator('.sw-scrim')).toBeHidden();
	await expect(page.locator('#sw-nav')).not.toHaveAttribute('inert', '');
	expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
	expect(await page.locator('#sw-nav').evaluate(el => el.getBoundingClientRect().left)).toBe(0);
});
