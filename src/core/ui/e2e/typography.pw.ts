import { test, expect, stubAuth } from './fixtures';
import type { Locator, Page } from '@playwright/test';

// The cascade decides which face a figure gets; happy-dom does not run it.

const DISK = {
	id: 1,
	device: '/dev/sdz',
	label: 'demo-1',
	serial: 'SERIAL123',
	model: 'MODEL-A',
	pool: 'mypool',
	current_tier: 'sleep',
	observed_states: [],
	wake_count_24h: 0,
	profile: {
		name: 'Generic / Unknown Drive',
		match: '.*',
		generic: true,
		researched: false,
		power_mgmt: 'unknown',
		tip: null,
		states: [{ state: 'STANDBY_Z', tier: 'sleep', source: 'base' }],
		variant: null,
	},
};
// The pool table only shows with more than one pool.
const DISKS = [DISK, { ...DISK, id: 2, device: '/dev/sdy', label: 'demo-2', serial: 'SERIAL456', pool: 'pool2' }];
const FLEET = {
	from: 1_700_000_000,
	to: 1_700_086_400,
	drives: DISKS.map(d => ({
		disk_id: d.id,
		now: { reading: 'STANDBY_Z', since: null, watts: 1, lower_bound: false, typical: true },
		totals: {
			used_wh: 48,
			no_standby_wh: 96,
			saved_wh: 48,
			standby_seconds: 43_200,
			observed_seconds: 86_400,
			wakes: 4,
			caveats: [],
			typical: { used: true, no_standby: true, saved: true },
		},
		day: [],
	})),
};

const face = (l: Locator, pseudo?: string) =>
	l.first().evaluate((e, p) => {
		const s = getComputedStyle(e, p);
		return [s.fontFamily.split(',')[0]!.replaceAll('"', ''), s.fontWeight, s.fontStyle].join(' ');
	}, pseudo);

async function stubPower(page: Page) {
	await stubAuth(page);
	await page.route(/\/api\/disks$/, r => r.fulfill({ json: DISKS }));
	await page.route(/\/api\/power\?/, r => r.fulfill({ json: FLEET }));
	await page.route(/\/api\/inspection$/, r => r.fulfill({ json: { pools: [] } }));
}

test('labels and metrics use Exo 2; controls and table figures stay mono', async ({ page }) => {
	await stubPower(page);
	await page.goto('/power?estimate=1', { waitUntil: 'domcontentloaded' });

	const table = page.getByRole('region', { name: 'Drive power' }).getByRole('table');
	await expect(table).toBeVisible();

	for (const label of ['.sw-topbar .eyebrow', '.sw-nav-heading', '.sw-tagline', '.sw-statpill .eyebrow'])
		expect(await face(page.locator(label)), label).toBe('Exo 2 500 normal');
	expect(await face(page.locator('.sw-topbar-title'))).toBe('Exo 2 600 normal');
	expect(await face(page.locator('.sw-statpill .sw-dd__est-num'))).toBe('Exo 2 500 italic');

	expect(await face(table.locator('td.sw-dd__est-num'))).toMatch(/^JetBrains Mono \d+ italic$/);
	for (const mono of ['.sw-nav-item', '.sw-dd__range button', '.sw-dd__tile-name'])
		expect(await face(page.locator(mono)), mono).toMatch(/^JetBrains Mono /);

	await page.setViewportSize({ width: 390, height: 844 });
	expect(await face(table.locator('td.sw-dd__est-num'), '::before')).toBe('Exo 2 500 normal');
});

test('every face, true italics included, loads from the app itself', async ({ page }) => {
	const foreign: string[] = [];
	page.on('request', r => {
		const url = new URL(r.url());
		if (url.protocol !== 'data:' && url.origin !== 'http://localhost:5173') foreign.push(r.url());
	});
	await stubPower(page);
	await page.goto('/power?estimate=1', { waitUntil: 'domcontentloaded' });
	await expect(page.locator('td.sw-dd__est-num').first()).toBeVisible();

	const loaded = () =>
		page.evaluate(() =>
			[...document.fonts]
				.filter(f => f.status === 'loaded')
				.map(f => [f.family.replaceAll('"', ''), f.weight, f.style].join(' ')),
		);
	await expect.poll(loaded).toContain('Exo 2 500 italic');
	await expect.poll(loaded).toContain('JetBrains Mono 400 italic');
	expect(foreign).toEqual([]);
});
