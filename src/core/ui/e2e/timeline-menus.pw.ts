import type { Locator, Page } from '@playwright/test';
import { expect, gotoPreview, test } from './fixtures';

// The panel clips its contents, so a menu rendered inside it was cropped. Each option
// must be the topmost element at its centre, including with the button at the bottom
// of the viewport, where the list has to open upwards.
test('the zoom and track menus are never cropped', async ({ page, consoleErrors }) => {
	await page.setViewportSize({ width: 1000, height: 700 });
	await gotoPreview(page);
	const card = page.locator('[data-shot="pool-collapsed"]');
	await card.scrollIntoViewIfNeeded();
	for (const [name, role] of [
		[/zoom/, 'menu'],
		['Track options', 'menu'],
	] as const) {
		const button = card.getByRole('button', { name });
		for (const block of ['start', 'end'] as const) {
			await button.evaluate((el, block) => el.scrollIntoView({ block }), block);
			await button.click();
			const menu = page.getByRole(role);
			const box = (await menu.boundingBox())!;
			expect(box.y).toBeGreaterThanOrEqual(0);
			expect(box.y + box.height).toBeLessThanOrEqual(700);
			const hidden = await menu.evaluate(
				m =>
					[...m.querySelectorAll('button')].filter(b => {
						const r = b.getBoundingClientRect();
						return !b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
					}).length,
			);
			expect(hidden).toBe(0);
			await page.keyboard.press('Escape');
			await expect(menu).toHaveCount(0);
		}
	}
	expect(consoleErrors).toEqual([]);
});

async function panel(page: Page) {
	await page.setViewportSize({ width: 1000, height: 700 });
	await gotoPreview(page);
	const card = page.locator('[data-shot="pool-collapsed"]');
	await card.scrollIntoViewIfNeeded();
	return {
		card,
		zoom: card.getByRole('button', { name: /zoom/ }),
		tracks: card.getByRole('button', { name: 'Track options' }),
	};
}

const rect = (l: Locator) => l.evaluate(el => el.getBoundingClientRect().toJSON() as DOMRect);

test('a menu follows its button when the layout above it moves', async ({ page }) => {
	const { card, zoom } = await panel(page);
	await zoom.evaluate(el => el.scrollIntoView({ block: 'center' }));
	await zoom.click();
	const menu = page.getByRole('menu');
	const before = await rect(menu);
	// What a panel above growing does: the button moves, nothing scrolls or resizes.
	await card.evaluate(el => {
		el.style.marginTop = '130px';
	});
	await expect.poll(async () => (await rect(menu)).top).toBeCloseTo(before.top + 130, 0);
	expect((await rect(menu)).top).toBeCloseTo((await rect(zoom)).bottom + 4, 0);
});

test('focus leaving a menu closes it, and a click away hands focus back', async ({ page }) => {
	const { zoom, tracks } = await panel(page);
	await tracks.focus();
	await page.keyboard.press('Enter');
	await expect(page.getByRole('menu', { name: 'Track options' })).toBeVisible();
	await page.keyboard.press('Shift+Tab');
	await expect(zoom).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(page.getByRole('menu')).toHaveCount(1);
	await expect(page.getByRole('menu', { name: 'Zoom' })).toBeVisible();

	await page.keyboard.press('Tab');
	await expect(page.getByRole('menuitemradio').first()).toBeFocused();
	await page.mouse.click(5, 5);
	await expect(page.getByRole('menu')).toHaveCount(0);
	await expect(zoom).toBeFocused();
});

test('Tab past the last item closes the menu and moves on in one press', async ({ page }) => {
	const { zoom } = await panel(page);
	await zoom.focus();
	await page.keyboard.press('Enter');
	await page.getByRole('menuitemradio').last().focus();
	await page.keyboard.press('Tab');
	await expect(page.getByRole('menu')).toHaveCount(0);
	await expect(zoom).not.toBeFocused();
});

test('a click on a menu’s own label leaves it open', async ({ page }) => {
	const { tracks } = await panel(page);
	await tracks.click();
	const menu = page.getByRole('menu', { name: 'Track options' });
	await menu.getByText('NOW MARKER').click();
	await expect(menu).toBeVisible();
	await menu.getByRole('menuitemcheckbox', { name: 'process' }).click();
	await expect(menu).toBeVisible();
});

test('a menu closes once its button scrolls out of view', async ({ page }) => {
	const { zoom } = await panel(page);
	await zoom.click();
	await expect(page.getByRole('menu')).toBeVisible();
	await zoom.evaluate(el => {
		const scroller = el.closest('.sw-content') as HTMLElement;
		scroller.scrollTop += el.getBoundingClientRect().bottom + 50;
	});
	await expect(page.getByRole('menu')).toHaveCount(0);
});

test('a menu stays inside a pinch-zoomed viewport', async ({ page }) => {
	const { zoom } = await panel(page);
	// Button low in the visual viewport but with room below it in the layout viewport,
	// so placing by window.innerHeight would open it downwards, out of sight.
	await zoom.evaluate(el => {
		(el.closest('.sw-content') as HTMLElement).scrollTop += el.getBoundingClientRect().top - 560;
	});
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Input.synthesizePinchGesture', { x: 950, y: 500, scaleFactor: 2, gestureSourceType: 'mouse' });
	await zoom.focus();
	await page.keyboard.press('Enter');
	const menu = page.getByRole('menu');
	await expect(menu).toBeVisible();
	const inside = await menu.evaluate(el => {
		const r = el.getBoundingClientRect();
		const vv = window.visualViewport!;
		return (
			vv.scale > 1 &&
			r.left >= vv.offsetLeft &&
			r.top >= vv.offsetTop &&
			r.right <= vv.offsetLeft + vv.width &&
			r.bottom <= vv.offsetTop + vv.height
		);
	});
	expect(inside).toBe(true);
});
