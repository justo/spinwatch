import { test, expect, gotoPreview, cardKeys } from './fixtures';

// Visual baselines were removed deliberately, not lost to flakiness fatigue.
//
// Two reasons, and the second is the decisive one:
//
//   They were not actually measuring the UI. A card's shot target is a
//   shrink-to-fit box, so its width lands on a fraction (the badges card sat at
//   386.203125px). Capturing rounds that to whole pixels, and which way it
//   rounds differs by Chromium build and platform — so the badges baseline
//   failed at 387-vs-386 on a machine where neither the component nor the CSS
//   had changed. Every content-hugging card carries the same trap.
//
//   The app has moved away from the design bundle these were captured from, so
//   a passing baseline asserts fidelity to a look we are no longer targeting.
//   A regression test that pins the wrong picture is worse than none: it costs
//   a re-approval on every honest change and catches nothing anyone wants.
//
// What survives here is the part that was always earning its keep — every card
// mounts and throws no app errors — plus the behavioural specs in
// `timeline-sync.pw.ts` (drag, hover, virtualization), which is what happy-dom
// genuinely cannot reach.
//
// If pixel comparison comes back once the UI settles, do not simply restore
// this test: give each shot target an integer-width box first, or the same
// rounding flake returns on the first machine with a different Chromium.

test('every preview card mounts with no app errors', async ({ page, consoleErrors }) => {
	test.slow(); // it visits every card
	await gotoPreview(page);
	expect((await cardKeys(page)).length).toBeGreaterThan(0);
	// Panels below the fold mount only once they are near the viewport.
	await page.$$eval('[data-shot]', async cards => {
		for (const card of cards) {
			card.scrollIntoView();
			await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
		}
	});
	await page.waitForTimeout(800);
	expect(consoleErrors, consoleErrors.join('\n')).toEqual([]);
});

test('gallery actions stay off the live server and leave dashboard preferences alone', async ({
	page,
	consoleErrors,
}) => {
	test.slow();
	const requests: string[] = [];
	page.on('request', request => {
		const { pathname } = new URL(request.url());
		if (pathname.startsWith('/api/') && pathname !== '/api/auth/status') requests.push(pathname);
	});
	await gotoPreview(page);
	const account = page.locator('[data-shot="settings-access"]');
	await account.getByLabel('Current password').fill('fixture');
	await account.getByLabel('New password', { exact: true }).fill('fixture replacement');
	await account.getByLabel('Repeat new password').fill('fixture replacement');
	await account.getByRole('button', { name: 'Change password' }).click();
	await expect(account.getByText('The preview gallery has no server.')).toBeVisible();
	await expect(page.locator('[data-shot="logs"] a[download]')).toHaveAttribute('href', /^data:/);

	const drawer = page.locator('[data-shot="dashboard-settings"]');
	await drawer.getByRole('button', { name: 'Dashboard settings' }).click();
	await drawer.getByRole('switch').first().click();
	expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('spinwatch:dashboard')))).toEqual(
		[],
	);
	expect(requests).toEqual([]);

	// Leaving the gallery must load a fresh document and fetch its own disk list.
	await page.route(/\/api\/power\?/, r => r.fulfill({ json: { drives: [] } }));
	await page.route(/\/api\/stats\/causes\?/, r =>
		r.fulfill({ json: { rows: [], total_wakes: 0, attributed_wakes: 0 } }),
	);
	await page.route(/\/api\/knowledge\/digest$/, r => r.fulfill({ json: { empty: true } }));
	await page.route(/\/api\/drive-database\/tier-changes$/, r => r.fulfill({ json: { empty: true } }));
	const disks = page.waitForResponse(r => new URL(r.url()).pathname === '/api/disks');
	await page.getByRole('link', { name: 'Back to dashboard' }).click();
	await disks;
	await expect(page.getByText('Waiting for drives…')).toBeVisible();
	expect(consoleErrors).toEqual([]);
});
