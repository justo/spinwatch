import type { Locator, Page } from '@playwright/test';
import { test, expect, stubAuth } from './fixtures';

// Settings (#719) on the real route: happy-dom has no layout, so it cannot tell whether the changes
// panel is on screen or whether it covers the field being edited.

const AT_BOOT = { stored: null, current: 'info', boot: 'info', applied: true };

async function stub(page: Page) {
	const config: Record<string, string> = { poll_interval_seconds: '30', continuous_attribution_enabled: 'true' };
	let tracing = false;
	await stubAuth(page);
	await page.route(/\/api\/config$/, async r => {
		if (r.request().method() === 'PATCH') Object.assign(config, r.request().postDataJSON());
		await r.fulfill({ json: r.request().method() === 'PATCH' ? { ok: true } : config });
	});
	await page.route(/\/api\/enhanced-tracing$/, async r => {
		if (r.request().method() !== 'GET') tracing = r.request().method() === 'PUT';
		await r.fulfill({ json: { requested: tracing, effective: { state: tracing ? 'on' : 'off', since_ms: null } } });
	});
	await page.route(/\/api\/notifications$/, r => r.fulfill({ json: { configured: false, min_severity: 'warn' } }));
	await page.route(/\/api\/log-levels$/, r => r.fulfill({ json: { core: AT_BOOT, probe: AT_BOOT } }));
	await page.route(/\/api\/pools\/monitoring$/, r =>
		r.fulfill({
			json: ['tank', 'pool2', 'pool3', 'pool4'].map(pool => ({
				pool,
				state: 'monitored',
				drives: 2,
				health: 'ONLINE',
			})),
		}),
	);
	return config;
}

async function box(l: Locator) {
	const b = await l.boundingBox();
	expect(b).not.toBeNull();
	return b!;
}

async function clearOfPanel(page: Page, field: Locator) {
	const panel = page.getByRole('region', { name: 'Changes' });
	const [f, p] = [await box(field), await box(panel)];
	return f.y + f.height <= p.y || f.x + f.width <= p.x;
}

for (const vp of [
	{ name: 'desktop', width: 1440, height: 900 },
	{ name: 'tablet', width: 820, height: 700 },
	{ name: 'phone', width: 390, height: 740 },
	{ name: 'small phone', width: 320, height: 568 },
]) {
	test(`${vp.name}: tracing and polling changes are both accounted for without scrolling`, async ({
		page,
		consoleErrors,
	}) => {
		await page.setViewportSize({ width: vp.width, height: vp.height });
		const config = await stub(page);
		await page.goto('/settings', { waitUntil: 'domcontentloaded' });
		const changes = page.getByRole('region', { name: 'Changes' });
		const sections = page.getByRole('navigation', { name: 'Settings sections' });

		const poll = page.getByRole('spinbutton', { name: 'Poll interval' });
		await poll.fill('60');
		await expect(changes.getByRole('button', { name: 'Save 1 change' })).toBeInViewport({ ratio: 1 });
		// The panel rises as the edit is listed; the field must end up clear of it.
		await expect.poll(() => clearOfPanel(page, poll)).toBe(true);
		await expect(poll).toBeInViewport({ ratio: 1 });

		await sections.getByRole('link', { name: 'Attribution' }).click();
		await page.getByRole('switch', { name: 'Enhanced tracing' }).click();
		await expect(changes.getByRole('list', { name: 'Unsaved' })).toHaveText(
			'Poll interval 30 seconds → 60 secondsEnhanced tracing off → on',
		);
		await expect(changes.getByRole('list', { name: 'Changed this visit' })).toHaveCount(0);
		await expect(changes.getByText('Enhanced tracing')).toBeInViewport({ ratio: 1 });
		expect(config.poll_interval_seconds).toBe('30');

		await changes.getByRole('button', { name: 'Save 2 changes' }).click();
		await expect(changes.getByRole('status')).toHaveText('Saved 2 changes');
		await expect(changes.getByRole('list', { name: 'Changed this visit' })).toContainText(
			'Enhanced tracing on · applied',
		);
		await expect(changes.getByText('60 seconds · saved')).toBeInViewport({ ratio: 1 });
		expect(config.poll_interval_seconds).toBe('60');

		await changes.getByRole('link', { name: 'Poll interval' }).click();
		await expect(poll).toBeFocused();
		await expect(poll).toBeInViewport({ ratio: 1 });
		expect(consoleErrors).toEqual([]);
	});
}

test('a list that loads late does not push the field being edited behind the changes', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 568 });
	await stub(page);
	let respond = () => {};
	const held = new Promise<void>(resolve => (respond = resolve));
	await page.route(/\/api\/pools\/monitoring$/, async r => {
		await held;
		await r.fallback();
	});
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	const poll = page.getByRole('spinbutton', { name: 'Poll interval' });
	await poll.fill('60');
	respond();
	await expect(page.getByText('pool4', { exact: true })).toBeAttached();
	await expect.poll(() => clearOfPanel(page, poll)).toBe(true);
	await expect(poll).toBeInViewport({ ratio: 1 });
});

test('growing content leaves the page alone once the field is scrolled away', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 460 });
	await stub(page);
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	await expect(page.getByText('pool4', { exact: true })).toBeAttached();
	const poll = page.getByRole('spinbutton', { name: 'Poll interval' });
	await poll.fill('60');
	await expect.poll(() => clearOfPanel(page, poll)).toBe(true);
	await page.mouse.move(160, 200);
	await page.mouse.wheel(0, -2000);
	await expect(poll).not.toBeInViewport();
	const grow = () => {
		const spacer = document.createElement('div');
		spacer.style.height = '80px';
		document.querySelector('.sw-set-main')!.append(spacer);
	};
	await page.evaluate(grow);
	await page.waitForTimeout(300);
	await expect(poll).not.toBeInViewport();
});

test('unsaved edits show in the nav from another page, and are there on return', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await stub(page);
	await page.goto('/settings#data', { waitUntil: 'domcontentloaded' });
	await page.getByRole('spinbutton', { name: 'Drive history' }).fill('90');
	const nav = page.locator('#sw-nav');
	await nav.getByRole('link', { name: 'Logs', exact: true }).click();
	await expect(page).toHaveURL(/\/logs$/);
	await nav.getByRole('link', { name: /^Settings.*unsaved changes/ }).click();
	await expect(page.getByRole('list', { name: 'Unsaved' })).toHaveText('Drive history forever → 90 days');
});

async function tabToVisible(page: Page, target: Locator) {
	for (let i = 0; i < 25 && !(await target.evaluate(el => el === document.activeElement)); i++) {
		await page.keyboard.press('Tab');
	}
	await expect(target).toBeFocused();
	await expect
		.poll(() =>
			target.evaluate(el => {
				const { left, top, width, height } = el.getBoundingClientRect();
				return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
			}),
		)
		.toBe(true);
}

test('the Diagnostics link clears the changes bar when tabbing at 200% zoom', async ({ page }) => {
	await page.setViewportSize({ width: 720, height: 450 });
	await stub(page);
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	await page.getByRole('spinbutton', { name: 'Poll interval' }).fill('60');
	await page
		.getByRole('navigation', { name: 'Settings sections' })
		.getByRole('link', { name: 'Diagnostics' })
		.press('Enter');
	await tabToVisible(page, page.getByRole('link', { name: 'new issue' }));
});

test('at 400% zoom a tall changes bar leaves the form and its own links reachable', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 256 });
	await stub(page);
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	await page.getByRole('spinbutton', { name: 'Poll interval' }).fill('60');
	const sections = page.getByRole('navigation', { name: 'Settings sections' });
	await sections.getByRole('link', { name: 'Attribution' }).press('Enter');
	await page.getByRole('switch', { name: 'Record I/O history' }).press('Space');
	await sections.getByRole('link', { name: 'TrueNAS' }).press('Enter');
	await page.locator('#platform-key').fill('example-only');
	await sections.getByRole('link', { name: 'Data' }).press('Enter');
	await tabToVisible(page, page.getByRole('spinbutton', { name: 'Drive history' }));
	const panel = page.getByRole('region', { name: 'Changes' });
	await tabToVisible(page, panel.getByRole('link', { name: 'Poll interval' }));
	await tabToVisible(page, panel.getByRole('button', { name: 'Save 2 changes' }));
});

test('after a failed save the error and focused Save button stay visible at 400% zoom', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 256 });
	await stub(page);
	await page.route(/\/api\/config$/, r =>
		r.request().method() === 'PATCH'
			? r.fulfill({ status: 500, json: { error: 'the database is locked' } })
			: r.fallback(),
	);
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	await page.getByRole('spinbutton', { name: 'Poll interval' }).fill('60');
	const panel = page.getByRole('region', { name: 'Changes' });
	const save = panel.getByRole('button', { name: 'Save 1 change' });
	await tabToVisible(page, save);
	await page.keyboard.press('Enter');
	await expect(panel.getByRole('alert')).toBeInViewport({ ratio: 1 });
	await expect(save).toBeFocused();
	await expect(save).toBeInViewport({ ratio: 1 });
});

test('tabbing to a log level clears the changes bar in the tablet layout', async ({ page }) => {
	await page.setViewportSize({ width: 1152, height: 720 });
	await stub(page);
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	await page.getByRole('spinbutton', { name: 'Poll interval' }).fill('60');
	await page
		.getByRole('navigation', { name: 'Settings sections' })
		.getByRole('link', { name: 'Diagnostics' })
		.press('Enter');
	const level = page.getByRole('radiogroup', { name: 'Core log level' }).getByRole('radio').first();
	await tabToVisible(page, level);
	await expect.poll(() => clearOfPanel(page, level)).toBe(true);
});

test('a tall changes bar leaves the focused pool switch and header visible in landscape', async ({ page }) => {
	await page.setViewportSize({ width: 844, height: 390 });
	await stub(page);
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	for (const name of ['Poll interval', 'EPC timer recheck', 'Heartbeat interval']) {
		await page.getByRole('spinbutton', { name }).fill('60');
	}
	const sections = page.getByRole('navigation', { name: 'Settings sections' });
	await sections.getByRole('link', { name: 'Attribution' }).press('Enter');
	await page.getByRole('switch', { name: 'Enhanced tracing' }).press('Space');
	await expect(page.getByRole('list', { name: 'Unsaved' })).toContainText('Enhanced tracing off → on');
	await sections.getByRole('link', { name: 'Monitoring' }).press('Enter');
	const pool = page.getByRole('switch', { name: 'Monitor tank' });
	await tabToVisible(page, pool);
	await expect.poll(() => clearOfPanel(page, pool)).toBe(true);
	await expect(page.locator('.sw-topbar')).toBeInViewport({ ratio: 1 });
});

test('native number validation agrees with Settings for saved values and drafts', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const config = await stub(page);
	config.attribution_window_seconds = '90';
	await page.goto('/settings', { waitUntil: 'domcontentloaded' });
	const poll = page.getByRole('spinbutton', { name: 'Poll interval' });
	await poll.fill('62');
	await expect(poll).toHaveJSProperty('validationMessage', '');
	await poll.fill('600');
	await poll.press('Enter');
	const save = page.getByRole('button', { name: 'Save 1 change' });
	await expect(save).toBeFocused();
	expect(config.poll_interval_seconds).toBe('30');
	await save.click();
	await expect(page.getByRole('region', { name: 'Changes' }).getByRole('status')).toHaveText('Saved 1 change');
	await expect(poll).toHaveJSProperty('validationMessage', '');
	await poll.fill('86401');
	await expect(poll).toHaveAttribute('aria-invalid', 'true');
	await expect(poll).not.toHaveJSProperty('validationMessage', '');
	await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Attribution' }).click();
	await expect(page.getByRole('spinbutton', { name: 'Attribution window' })).toHaveJSProperty('validationMessage', '');
	const gap = page.getByRole('spinbutton', { name: 'Session gap' });
	await gap.fill('125');
	await expect(gap).toHaveJSProperty('validationMessage', '');
});
