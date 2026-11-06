import { test, expect, gotoPreview } from './fixtures';

// #428 in a real browser: the marker line's position on the pool timeline, which
// happy-dom cannot lay out. The comparison's figures are vitest's (ChangeComparisonView.test.tsx).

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
