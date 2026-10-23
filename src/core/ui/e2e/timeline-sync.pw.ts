import { test, expect, gotoPreview } from './fixtures';

// The DriveTimelinePanel Phase 4 behaviors (#13) — exactly the things happy-dom
// can't exercise: real layout/scroll, IntersectionObserver virtualization, pointer
// drag with capture, and compositor CSS-var transforms.
const G = '[data-shot="drive-timeline-group"]';
const S = '[data-shot="drive-timeline-stress"]';
const layers = (sel: string) => `${sel} [data-testid="scroll-layer"]`;
const pans = (page: import('@playwright/test').Page, sel: string) =>
	page.$$eval(layers(sel), els => els.map(e => (e as HTMLElement).style.getPropertyValue('--dtp-pan')));

test('group card virtualizes until scrolled into view', async ({ page }) => {
	await gotoPreview(page);
	// below the fold on load → placeholder, no scroll layers mounted
	await expect(page.locator(layers(G))).toHaveCount(0);
	await page.locator(G).scrollIntoViewIfNeeded();
	await expect(page.locator(layers(G))).toHaveCount(2);
});

test('hover on one panel syncs crosshair + highlight across the group', async ({ page }) => {
	await gotoPreview(page);
	await page.locator(G).scrollIntoViewIfNeeded();
	await expect(page.locator(layers(G))).toHaveCount(2);
	// hover(), not mouse.move(): it fails naming whatever covers the panel. An open
	// drawer from another preview card did, and the test read "0 crosshairs" (#255).
	await page.locator(layers(G)).first().hover();
	// crosshair + segment highlight appear on BOTH grouped panels (shared store view)
	await expect(page.locator(`${G} [data-testid="crosshair"]`)).toHaveCount(2);
	await expect(page.locator(`${G} [data-testid="power-highlight"]`)).toHaveCount(2);
});

test('drag on one panel slides all grouped layers, resets on release', async ({ page }) => {
	await gotoPreview(page);
	await page.locator(G).scrollIntoViewIfNeeded();
	await expect(page.locator(layers(G))).toHaveCount(2);
	const box = (await page.locator(layers(G)).first().boundingBox())!;
	const cy = box.y + box.height / 2;
	await page.mouse.move(box.x + 220, cy);
	await page.mouse.down();
	await page.mouse.move(box.x + 160, cy); // leftward, well past the drag threshold
	// Behaviour, not geometry: every layer carries the same leftward offset. The
	// exact pixel value depends on DPR snapping and pointer coalescing.
	await expect
		.poll(async () => {
			const v = (await pans(page, G)).map(parseFloat);
			return v.length === 2 && v[0] === v[1] && v[0] < 0;
		})
		.toBe(true);
	await page.mouse.up();
	await expect.poll(async () => (await pans(page, G)).map(parseFloat)).toEqual([0, 0]);
});

test('a drag drops the crosshair, which returns after release', async ({ page }) => {
	await gotoPreview(page);
	await page.locator(G).scrollIntoViewIfNeeded();
	await expect(page.locator(layers(G))).toHaveCount(2);
	const box = (await page.locator(layers(G)).first().boundingBox())!;
	const cy = box.y + box.height / 2;
	const crosshair = page.locator(`${G} [data-testid="crosshair"]`);

	await page.mouse.move(box.x + 220, cy);
	await expect(crosshair).toHaveCount(2);

	// Mid-drag the bands slide but the crosshair reads the committed window, so its
	// readout and the segment highlight it drives would describe the wrong instant.
	await page.mouse.down();
	await page.mouse.move(box.x + 160, cy);
	await expect(crosshair).toHaveCount(0);
	await expect(page.locator(`${G} [data-testid="power-highlight"]`)).toHaveCount(0);

	// Released: the next move re-establishes it against the newly committed window.
	await page.mouse.up();
	await page.mouse.move(box.x + 200, cy);
	await expect(crosshair).toHaveCount(2);
});

test('30-panel group mounts only the visible panels', async ({ page }) => {
	await gotoPreview(page);
	await page.locator(S).scrollIntoViewIfNeeded();
	// Retried as one block: a single count can land mid-swap under parallel workers.
	await expect(async () => {
		const mounted = await page.locator(layers(S)).count();
		const placeholders = await page.locator(`${S} div[aria-hidden="true"]`).count();
		expect(mounted).toBeGreaterThan(0);
		expect(mounted).toBeLessThan(30); // virtualized: cost scales with visible, not total
		expect(mounted + placeholders).toBe(30);
	}).toPass({ timeout: 5_000 });
});

test('a drag or a wheel-zoom turns follow off on every panel (#188)', async ({ page }) => {
	await gotoPreview(page);
	await page.locator(G).scrollIntoViewIfNeeded();
	await expect(page.locator(layers(G))).toHaveCount(2);
	const toggles = page.locator(`${G} [data-testid="live-follow"]`);
	const box = (await page.locator(layers(G)).first().boundingBox())!;
	const cy = box.y + box.height / 2;

	await toggles.first().click();
	await expect(toggles).toHaveCount(2);
	for (const t of await toggles.all()) await expect(t).toHaveAttribute('aria-pressed', 'true');

	await page.mouse.move(box.x + 220, cy);
	await page.mouse.down();
	await page.mouse.move(box.x + 160, cy);
	await page.mouse.up();
	for (const t of await toggles.all()) await expect(t).toHaveAttribute('aria-pressed', 'false');

	await toggles.first().click();
	await expect(toggles.first()).toHaveAttribute('aria-pressed', 'true');
	await page.mouse.move(box.x + 200, cy);
	await page.mouse.wheel(0, -120);
	for (const t of await toggles.all()) await expect(t).toHaveAttribute('aria-pressed', 'false');
});
