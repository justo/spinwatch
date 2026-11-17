import type { Page } from '@playwright/test';
import { test, expect, stubAuth } from './fixtures';
import { REMEDIES_OFF, REMEDIES_ON, SCRIPT } from './remedies';

// System changes (#426) on the real route: the clipboard, the native select and
// the kill switch's effect on the nav are what happy-dom cannot prove.

async function stub(page: Page, on: boolean) {
	await stubAuth(page);
	await page.route(/\/api\/config$/, r => r.fulfill({ json: on ? {} : { system_changes_enabled: 'false' } }));
	await page.route(/\/api\/remedies$/, r => r.fulfill({ json: on ? REMEDIES_ON : REMEDIES_OFF }));
	await page.route(/\/api\/inspection$/, r =>
		r.fulfill({ json: { generated_at: 0, recording: true, coverage_24h: 1, pools: [] } }),
	);
}

const card = '[data-remedy="truenas-spindown"]';

test('the nav leads to the page and the card offers both paths as tabs', async ({ page, consoleErrors }) => {
	await stub(page, true);
	await page.goto('/inspection', { waitUntil: 'domcontentloaded' });
	await page.getByRole('link', { name: 'System changes' }).click();
	await expect(page).toHaveURL(/\/changes$/);
	await expect(page.locator(card)).toBeVisible();
	await expect(page.locator(`${card} [data-path="diy"]`)).toBeVisible();
	await page.getByRole('tab', { name: 'SpinWatch managed' }).click();
	await expect(page.getByRole('button', { name: 'Preview the change' })).toBeDisabled();
	expect(consoleErrors).toEqual([]);
});

test('copy puts the script on the clipboard byte for byte', async ({ page, context }) => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await stub(page, true);
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	const script = page.locator(`${card} [data-artefact="script"]`);
	await script.getByRole('button', { name: /^Copy/ }).click();
	await expect(script.getByRole('button', { name: 'Copied' })).toHaveText('Copied');
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SCRIPT);
});

test('picking another pool rewrites the commands for it', async ({ page }) => {
	await stub(page, true);
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	const init = page.locator(`${card} [data-artefact="init"]`);
	await expect(init).toContainText('/bin/sh /mnt/fast/spinwatch/spindown.sh');
	await page.locator(`${card} select`).selectOption({ label: 'pool2' });
	await expect(init).toContainText('/bin/sh /mnt/pool2/spinwatch/spindown.sh');
	await expect(page.locator(card)).not.toContainText('/mnt/fast/');
});

test('the long script scrolls inside its box, never the page, on a phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 780 });
	await stub(page, true);
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	const code = page.locator(`${card} [data-artefact="script"] pre`);
	await expect(code).toBeVisible();
	const box = await code.evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
	expect(box.scroll).toBeGreaterThan(box.client);
	const content = await page.evaluate(() => {
		const c = document.querySelector('.sw-content')!;
		return c.scrollWidth - c.clientWidth;
	});
	expect(content).toBeLessThanOrEqual(1);
});

test('switched off: no nav entry, and the page points to Settings', async ({ page }) => {
	await stub(page, false);
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	// The disabled page only renders once the config has resolved, so the nav check below is not vacuous.
	await expect(page.locator('[data-state="disabled"]')).toContainText('switched off');
	await expect(page.getByRole('link', { name: 'Sleep inspection' })).toBeVisible();
	await expect(page.getByRole('link', { name: 'System changes' })).toHaveCount(0);
	await expect(page.locator(card)).toHaveCount(0);
});
