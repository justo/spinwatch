import { test, expect, gotoPreview } from './fixtures';

// #428 in a real browser: the comparison's figures and row selection, and the
// marker line's position on the pool timeline, which happy-dom cannot lay out.

test('the before/after card shows each subject and follows the selected row', async ({ page, consoleErrors }) => {
	await gotoPreview(page);
	const card = page.locator('[data-shot="change-comparison"]');
	await card.scrollIntoViewIfNeeded();

	const pool = card.locator('[data-subject="backup"]');
	await expect(pool.locator('[data-col="asleep"]')).toContainText('29%');
	await expect(pool.locator('[data-col="asleep"]')).toContainText('92%');
	await expect(pool.locator('[data-col="asleep"] [data-trend]')).toHaveAttribute('data-trend', 'better');
	await expect(pool.locator('[data-col="observed"]')).toContainText('10 hours unobserved, left out');

	await expect(card.getByRole('table', { name: 'Wake causes for backup' })).toContainText('restic');
	await card.getByRole('button', { name: 'backup-1' }).click();
	await expect(card.getByRole('table', { name: 'Wake causes for backup-1' })).not.toContainText('restic');

	await expect(page.locator('[data-shot="change-comparison-short"]').getByRole('note')).toContainText(
		'Less than a day either side',
	);
	expect(consoleErrors, consoleErrors.join('\n')).toEqual([]);
});

test('a change marker is drawn on the pool timeline at its time, linking to its before/after', async ({ page }) => {
	await gotoPreview(page);
	const card = page.locator('[data-shot="pool-expanded"]');
	await card.scrollIntoViewIfNeeded();
	const line = card.getByTestId('change-marker');
	await expect(line).toHaveCount(1);
	await expect(card.getByRole('link', { name: 'Before and after: Moved an app dataset onto tank' })).toHaveAttribute(
		'href',
		'/markers/1',
	);

	// Six hours before the right edge of a 24h window: three quarters across the surface.
	const surface = await card.locator('.dtp-surface').boundingBox();
	const at = await line.boundingBox();
	expect(surface && at).toBeTruthy();
	const frac = (at!.x - surface!.x) / surface!.width;
	expect(frac).toBeGreaterThan(0.73);
	expect(frac).toBeLessThan(0.77);
});
