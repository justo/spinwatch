import { test, expect, stubAuth } from './fixtures';
import type { Page } from '@playwright/test';
import type { ChangeMarker, FleetPower } from '@spinwatch/shared';
import { REMEDIES_ON } from './remedies';
import { improvementComparison } from '../src/components/changes/fixtures';

// Layout at phone and tablet widths: happy-dom has no box model and evaluates no
// media query, so the whole responsive ladder is invisible to vitest.

const WIDTHS = [
	{ name: '320 (small phone)', width: 320, height: 700 },
	{ name: '390 (phone)', width: 390, height: 780 },
	{ name: '768 (tablet)', width: 768, height: 900 },
];

const ROUTES = [
	'/',
	'/power',
	'/timeline',
	'/events',
	'/processes',
	'/markers/2',
	'/inspection',
	'/changes',
	'/settings',
	'/settings#attribution',
	'/settings#data',
	'/settings#truenas',
	'/settings#account',
	'/settings#diagnostics',
	'/models',
	'/system',
	'/logs',
];

const IDENTITIES = [
	{
		id: 1,
		process: 'a-process-name-long-enough-to-crowd-a-phone-row',
		raw_process: 'proc',
		container_name: '',
		compose_project: 'ix-foobar',
		compose_service: 'a-service-name-that-also-runs-long',
		first_seen: 1_700_000_000,
		last_seen: 1_700_000_000,
		wakes: 1234,
		sessions: 56,
		reads: 7890,
		writes: 12,
		pools: ['tank', 'pool2'],
		program: { id: 'x', label: 'A recognised program with a long label' },
	},
];

const PROCESS_GROUPS = [
	{
		name: 'a-process-name-long-enough-to-crowd-a-phone-row',
		members: 2,
		raw_processes: ['proc'],
		apps: [{ container_name: '', compose_project: 'ix-foobar', compose_service: 'a-service-name-that-also-runs-long' }],
		first_seen: 1_700_000_000,
		last_seen: 1_700_000_000,
		wakes: 1234,
		sessions: 56,
		reads: 7890,
		writes: 12,
		pools: ['tank', 'pool2'],
		programs: [{ id: 'x', label: 'A recognised program with a long label' }],
	},
];

const DISKS = [
	{
		id: 1,
		device: '/dev/sdz',
		label: 'demo-1',
		serial: 'SERIAL123',
		model: 'MODEL-A',
		pool: 'mypool',
		current_tier: 'sleep',
		observed_states: ['IDLE_C', 'STANDBY_Z'],
		wake_count_24h: 3,
		vdev_state: null,
		vdev_note: null,
		vdev_read: null,
		vdev_write: null,
		vdev_cksum: null,
		profile: {
			name: 'Generic / Unknown Drive',
			match: '.*',
			generic: true,
			researched: false,
			power_mgmt: 'unknown',
			tip: null,
			states: [
				{ state: 'IDLE_C', tier: 'low_power', source: 'researched', label: 'heads parked, reduced RPM (85–90%)' },
				{ state: 'STANDBY_Z', tier: 'sleep', source: 'base' },
			],
			variant: null,
		},
	},
];
const POWER_DISKS = [
	...DISKS,
	{ ...DISKS[0]!, id: 2, device: '/dev/sdy', label: 'demo-2', serial: 'SERIAL456', pool: 'pool2' },
];
const FLEET_POWER: FleetPower = {
	from: 1_700_000_000,
	to: 1_700_086_400,
	drives: POWER_DISKS.map(disk => ({
		disk_id: disk.id,
		now: { reading: 'STANDBY_Z', since: null, watts: 1, lower_bound: false },
		totals: {
			used_wh: 48,
			no_standby_wh: 96,
			saved_wh: 48,
			standby_seconds: 43_200,
			observed_seconds: 86_400,
			wakes: 4,
			caveats: [],
		},
		day: [],
	})),
};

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
		attribution_source: 'disk_read',
		identity_id: null,
	},
];

const INSPECTION_CHECK = {
	id: 'io_busy',
	input: "What's keeping it busy, over time",
	issues: [84],
	verdict: 'info',
	summary: 'Busiest identity was some-daemon at 12%; the bar is 80%.',
	facts: [{ label: 'ix-some-very-long-container-name-for-wrapping-1 (container)', value: '12% of 12h' }],
	alerts: [],
};
const INSPECTION = {
	generated_at: 0,
	recording: true,
	coverage_24h: 1,
	pools: [
		{
			pool: 'mypool',
			checks: [INSPECTION_CHECK],
			disks: [{ disk_id: 1, name: 'demo-1', model: 'MODEL-A', tier: 'sleep', checks: [INSPECTION_CHECK], changes: [] }],
		},
	],
};

// Enough rows for the tables to render; everything else stays the empty stub.
// The digest needs its real shape rather than the catch-all's `[]` — the card
// reads into it unguarded, and the dashboard white-screens on the difference.
async function stubData(page: Page) {
	await stubAuth(page);
	await page.route(/\/api\/disks$/, r => r.fulfill({ json: POWER_DISKS }));
	await page.route(/\/api\/power\?/, r => r.fulfill({ json: FLEET_POWER }));
	await page.route(/\/api\/events(\?|$)/, r => r.fulfill({ json: EVENTS }));
	await page.route(/\/api\/identities$/, r => r.fulfill({ json: IDENTITIES }));
	await page.route(/\/api\/process-groups(\?|$)/, r => r.fulfill({ json: PROCESS_GROUPS }));
	await page.route(/\/api\/alerts/, r => r.fulfill({ json: { alerts: [], unacked: 0, total: 0 } }));
	await page.route(/\/api\/config$/, r => r.fulfill({ json: {} }));
	await page.route(/\/api\/inspection$/, r => r.fulfill({ json: INSPECTION }));
	await page.route(/\/api\/stats\/causes\?/, r =>
		r.fulfill({
			json: {
				rows: [
					{
						process: 'a-process-name-long-enough-to-crowd-a-phone-row',
						source: 'process',
						wakes: 1234,
						last_wake_at: 1_700_000_000,
						last_wake_pool: 'mypool',
						identity_id: 1,
						identity_count: 1,
					},
				],
				total_wakes: 1235,
				attributed_wakes: 1234,
			},
		}),
	);
	await page.route(/\/api\/remedies$/, r => r.fulfill({ json: REMEDIES_ON }));
	await page.route(/\/api\/change-markers$/, r => r.fulfill({ json: [improvementComparison().marker] }));
	await page.route(/\/api\/change-markers\/2\/comparison/, r => r.fulfill({ json: improvementComparison() }));
	await page.route(/\/api\/knowledge\/digest$/, r => r.fulfill({ json: { empty: true } }));
	// Same reason as the digest: the catch-all answers every other route with
	// `[]`, and System reads `compat.checks.length` straight off it.
	await page.route(/\/api\/compat$/, r => r.fulfill({ json: { ok: true, checks: [] } }));
}

// `.sw-main` clips overflow, so content wider than the shell is cropped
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
		// Seven full page loads through the dev server's on-demand transforms, and
		// the three widths run in parallel against one cold server. Measured at
		// ~90s for this loop on its own, which is exactly what test.slow() allows.
		test.setTimeout(240_000);
		await page.setViewportSize({ width: vp.width, height: vp.height });
		await stubData(page);
		// A route that throws renders the boundary's fallback, which overflows by
		// nothing; it never reaches pageerror, so look for the fallback too.
		const crashes: string[] = [];
		page.on('pageerror', e => crashes.push(e.message));
		for (const route of ROUTES) {
			crashes.length = 0;
			await page.goto(route, { waitUntil: 'domcontentloaded' });
			await page.waitForSelector('.sw-content');
			if (route === '/' && vp.width === 390) {
				const wakeRow = page.locator('.sw-wake-table tbody tr').first();
				await expect(wakeRow.getByText('a-process-name-long-enough-to-crowd-a-phone-row')).toBeVisible();
				await page.evaluate(() => document.fonts.ready);
				const cellOverflow = await wakeRow
					.locator('td')
					.evaluateAll(cells => cells.map(cell => cell.scrollWidth - cell.clientWidth));
				expect(cellOverflow, 'Wake causes should fit within their columns').toEqual([0, 0, 0, 0]);
			}
			if (route === '/power') {
				const controls = page.locator('#sw-subbar .sw-dd__controls');
				await expect(controls.getByRole('switch')).toBeVisible();
				await page.evaluate(() => document.fonts.ready);
				const layout = await controls.evaluate(bar => {
					const toggle = bar.querySelector('button[role="switch"]')!.getBoundingClientRect();
					const group = bar.querySelector('[role="radiogroup"]')!;
					const ranges = group.getBoundingClientRect();
					const overlap =
						Math.min(toggle.right, ranges.right) > Math.max(toggle.left, ranges.left) &&
						Math.min(toggle.bottom, ranges.bottom) > Math.max(toggle.top, ranges.top);
					return { overlap, overflow: group.scrollWidth - group.clientWidth };
				});
				expect(layout.overlap, 'Estimate switch overlaps the range controls').toBe(false);
				expect(layout.overflow, 'Some range controls are clipped').toBeLessThanOrEqual(1);
				await expect(page.getByRole('region', { name: 'Drive power' }).getByRole('table')).toBeVisible();
			}
			const o = await overflow(page);
			crashes.push(...(await page.locator('.sw-render-error').allTextContents()));
			expect(crashes, `${route} threw while rendering`).toEqual([]);
			expect(o.doc, `${route} scrolls the document sideways`).toBeLessThanOrEqual(1);
			expect(o.content, `${route} overflows the content column`).toBeLessThanOrEqual(1);
		}
	});
}

test('the old probe-only Logs URL lands on the merged Logs page', async ({ page }) => {
	await stubData(page);
	await page.goto('/probe/logs', { waitUntil: 'domcontentloaded' });
	await expect(page).toHaveURL(/\/logs$/);
	await expect(page.getByRole('group', { name: 'Source' })).toBeVisible();
});

test('dense tables stack into labelled cards on a phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 780 });
	await stubData(page);
	await page.goto('/processes', { waitUntil: 'domcontentloaded' });
	const cell = page.locator('.sw-table--stack td[data-label="Process"]').first();
	await expect(cell).toBeVisible();
	// The header row is what the per-cell data-label replaces.
	await expect(page.locator('.sw-table--stack thead')).toBeHidden();
	expect(await cell.evaluate(el => getComputedStyle(el, '::before').content)).toContain('Process');
	// A stacked row is a block, not a table row: that is what lets it wrap.
	expect(await cell.evaluate(el => getComputedStyle(el.parentElement!).display)).toBe('block');
});

test('a dashboard card can be dragged down across several rows', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 1024 });
	await stubData(page);
	await page.route(/\/api\/preferences\/dashboard$/, r =>
		r.fulfill({ json: r.request().method() === 'GET' ? { value: null } : { ok: true } }),
	);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	await page.getByRole('button', { name: 'Dashboard settings' }).click();

	const list = page.getByRole('list', { name: 'Stat cards' });
	const rows = list.getByRole('listitem');
	const handle = list.getByRole('button', { name: 'Reorder Live power', exact: true });
	// The drawer slides in; measure the rows once it has stopped moving.
	await expect
		.poll(async () => {
			const a = await list.boundingBox();
			await page.waitForTimeout(50);
			const b = await list.boundingBox();
			return a !== null && b !== null && a.x === b.x && a.y === b.y;
		})
		.toBe(true);
	await handle.hover();
	const start = (await handle.boundingBox())!;
	const target = (await rows.nth(4).boundingBox())!;
	await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
	await page.mouse.down();
	await page.mouse.move(target.x + target.width / 2, target.y + target.height * 0.9, { steps: 24 });
	await page.mouse.up();

	await expect(rows.nth(4)).toHaveAttribute('data-testid', 'stat-card-live-power');
	await expect(list.locator('.is-dragging')).toHaveCount(0);
});

test('a recent version marker stays clickable alongside a change at the same time', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 900 });
	await stubData(page);
	const at = Math.floor(Date.now() / 1000) - 10;
	const marker: ChangeMarker = {
		id: 1,
		at,
		created_at: at,
		scope: { type: 'system' },
		detail: null,
		kind: 'app_version_changed',
		source: 'detected',
		label: 'SpinWatch 1.0.0 → 1.1.0',
	};
	await page.route(/\/api\/change-markers\?/, r =>
		r.fulfill({
			json: [marker, { ...marker, id: 2, kind: 'operator', source: 'operator', label: 'Changed a pool setting' }],
		}),
	);
	await page.route(/\/api\/timeline\/states\?/, r => {
		const q = new URL(r.request().url()).searchParams;
		const tile = Number(q.get('tile'));
		const to = Number(q.get('to'));
		const disks = Object.fromEntries(
			q
				.get('disks')!
				.split(',')
				.map(id => [id, { start: null, t: [], s: [], truncated: false }]),
		);
		const tiles = [];
		for (let from = Number(q.get('from')); from < to; from += tile) tiles.push({ from, coverage: [], disks });
		return r.fulfill({ json: { epoch: 'demo', now: at, settled_to: to, tile, states: [], tiles } });
	});
	await page.route(/\/api\/preferences\/dashboard$/, r => r.fulfill({ json: { value: null } }));
	await page.goto('/');
	const timeline = page.getByRole('group', { name: /^mypool pool activity timeline/ });
	const change = timeline.getByRole('link', { name: 'Before and after: Changed a pool setting' });
	const version = timeline.getByRole('link', { name: 'Before and after: SpinWatch 1.0.0 → 1.1.0' });
	await expect(change).toBeVisible();
	await expect(version).toHaveCount(0);
	await page.getByRole('button', { name: 'Dashboard settings' }).click();
	await page.getByRole('switch', { name: 'App version markers' }).click();
	await page.keyboard.press('Escape');
	await change.click({ trial: true });
	await version.click({ trial: true });
	const bounds = (await timeline.boundingBox())!;
	const flag = (await version.boundingBox())!;
	expect(flag.x + flag.width).toBeLessThanOrEqual(bounds.x + bounds.width);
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
	// The page behind the scrim must not scroll under it. Polled, not read once:
	// the lock and its release are a passive effect, so they land after the commit
	// the assertions above are watching for.
	await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('hidden');

	await page.keyboard.press('Escape');
	await expect(button).toHaveAttribute('aria-expanded', 'false');
	await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('');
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
	await expect.poll(() => page.evaluate(() => document.body.style.overflow)).toBe('');
	expect(await page.locator('#sw-nav').evaluate(el => el.getBoundingClientRect().left)).toBe(0);
});
