import { test, expect, gotoPreview } from './fixtures';

test('model-specific power mappings render without badges and Escape closes the focused dialog', async ({
	page,
	consoleErrors,
}) => {
	await gotoPreview(page);
	const card = page.locator('[data-shot="pool-expanded"]');
	await card.scrollIntoViewIfNeeded();
	const button = card.getByTestId('drive-profile-button').first();
	await button.click();
	const dialog = page.getByTestId('drive-profile-popover');
	await expect(dialog).toBeFocused();
	await expect(dialog).toContainText('model-specific entry');
	await expect(dialog.getByTestId('profile-state-ACTIVE')).toContainText('spinning');
	await expect(dialog).not.toContainText('researched');
	await page.keyboard.press('Tab');
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(button).toBeFocused();
	expect(consoleErrors).toEqual([]);
});
