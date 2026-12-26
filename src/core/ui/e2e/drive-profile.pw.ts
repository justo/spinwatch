import { test, expect, gotoPreview } from './fixtures';

test('observed power levels render without badges and Escape closes the focused dialog', async ({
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
	await expect(dialog.getByTestId('profile-state-ACTIVE')).toContainText('spinning');
	await expect(dialog.getByTestId('profile-state-STANDBY_Z')).toContainText('asleep');
	await expect(dialog.getByTestId('profile-state-IDLE_B')).toHaveCount(0);
	await expect(dialog).not.toContainText('unverified');
	await page.keyboard.press('Tab');
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
	await expect(button).toBeFocused();
	expect(consoleErrors).toEqual([]);
});
