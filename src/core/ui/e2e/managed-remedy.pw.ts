import type { Page } from '@playwright/test';
import { test, expect, stubAuth } from './fixtures';
import { REMEDY } from './remedies';
import { managedSpindown } from '@spinwatch/shared';

// The managed path (#430) end to end in a real browser, against a stubbed API
// that changes as the server's would: key saved, preview, typed apply, undo.

const KEY = { configured: true, username: 'swremedy', updated_at: 1 };
const PREVIEW = {
	fingerprint: 'sha256:abc',
	plan: managedSpindown(),
};
const result = (o: Record<string, unknown>) => ({
	ok: true,
	code: 'ok',
	message: 'applied',
	init_ids: [1],
	cron_ids: [3, 4],
	created: [],
	kept: [],
	deleted: [],
	refused: [],
	runs: [],
	...o,
});

type State = { key: boolean; recorded: boolean; applyAnswer?: Record<string, unknown> };

async function stub(page: Page, state: State) {
	const calls: { method: string; url: string; confirm: string | null; body: unknown }[] = [];
	await stubAuth(page);
	await page.route(/\/api\/config$/, r => r.fulfill({ json: {} }));
	await page.route(/\/api\/remedies$/, r =>
		r.fulfill({
			json: {
				enabled: true,
				remedies: [
					{
						...REMEDY,
						status: {
							...REMEDY.status,
							state: state.recorded ? 'applied_by_spinwatch' : 'not_applied',
						},
						managed: {
							available: state.key,
							reason: state.key ? '' : 'Needs a Full Admin TrueNAS API key, entered above.',
							key: state.key ? KEY : { configured: false },
							platform_key_writes: false,
							recorded: state.recorded ? { init_ids: [1], cron_ids: [3, 4], applied_at: 1 } : null,
							can_undo: state.recorded && state.key,
						},
					},
				],
			},
		}),
	);
	await page.route(/\/api\/remedies\/(write-key|truenas-spindown\/.*)$/, async r => {
		const req = r.request();
		const body = req.postData() ? (JSON.parse(req.postData()!) as unknown) : null;
		calls.push({ method: req.method(), url: req.url(), confirm: req.headers()['x-spinwatch-confirm'] ?? null, body });
		if (req.url().endsWith('/write-key')) {
			state.key = req.method() === 'PUT';
			return r.fulfill({ json: state.key ? KEY : { configured: false } });
		}
		if (req.url().endsWith('/preview')) return r.fulfill({ json: PREVIEW });
		if (req.url().endsWith('/apply')) {
			const answer = state.applyAnswer ?? result({});
			state.recorded = (answer.cron_ids as number[]).length > 0;
			return r.fulfill({ json: answer });
		}
		state.recorded = false;
		return r.fulfill({ json: result({ message: 'removed', init_ids: [], cron_ids: [] }) });
	});
	return calls;
}

const managed = '[data-remedy="truenas-spindown"] [data-path="managed"]';

async function openManaged(page: Page) {
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	await page.getByRole('tab', { name: 'SpinWatch managed' }).click();
	return page.locator(managed);
}

test('enter a key, preview, apply, then undo', async ({ page, consoleErrors }) => {
	const state: State = { key: false, recorded: false };
	const calls = await stub(page, state);
	const m = await openManaged(page);

	await expect(m.locator('[data-warning="root"]')).toContainText('can change anything on your NAS');
	await expect(m.getByRole('button', { name: 'Apply fix' })).toBeDisabled();
	await m.getByLabel('TrueNAS user').fill('swremedy');
	await m.getByLabel(/API key/).fill('7-secret');
	await m.getByRole('button', { name: 'Check and save' }).click();
	await expect(m.getByText(/A write key for/)).toBeVisible();
	await expect(m.locator('[data-warning="root"]')).toBeVisible();

	await m.getByRole('button', { name: 'Apply fix' }).click();
	const dialog = page.getByRole('dialog');
	await expect(dialog.locator('[data-section="preview"] tbody tr')).toHaveCount(3);
	await dialog.getByRole('button', { name: 'Apply fix' }).click();
	await expect(m.getByRole('status')).toContainText('applied');
	await expect(m.getByText('SpinWatch is managing this fix.', { exact: true })).toBeVisible();
	await expect(m.locator('[data-warning="root"]')).toBeVisible();
	await expect(m.getByRole('button', { name: 'Re-apply fix' })).toHaveCount(0);

	await m.getByRole('button', { name: 'Remove fix' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Remove fix' }).click();
	await expect(m.getByRole('status')).toContainText('removed');

	const writes = calls.filter(c => c.method !== 'GET');
	expect(writes.map(c => [c.method, c.url.replace(/^.*\/api/, ''), c.confirm])).toEqual([
		['PUT', '/remedies/write-key', 'remedy-write-key'],
		['POST', '/remedies/truenas-spindown/apply', 'remedy-apply'],
		['POST', '/remedies/truenas-spindown/undo', 'remedy-undo'],
	]);
	expect(writes[1]!.body).toEqual({ fingerprint: 'sha256:abc', confirm: 'apply' });
	expect(consoleErrors).toEqual([]);
});

test('a refused apply shows why, and delete key takes the managed path away', async ({ page }) => {
	const state: State = {
		key: true,
		recorded: false,
		applyAnswer: result({
			ok: false,
			code: 'drift',
			message: 'SpinWatch-tagged entries already exist and differ from the plan; nothing was changed',
			init_ids: [],
			cron_ids: [],
			refused: [{ kind: 'cron_job', id: 7, reason: 'tagged but differs from the plan' }],
		}),
	};
	await stub(page, state);
	const m = await openManaged(page);
	await m.getByRole('button', { name: 'Apply fix' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Apply fix' }).click();
	await expect(m.getByRole('status')).toHaveAttribute('data-outcome', 'drift');
	await expect(m.getByRole('status')).toContainText('Cron job 7');

	await m.getByRole('button', { name: 'Delete key' }).click();
	await m.getByRole('button', { name: 'Delete it now' }).click();
	await expect(m.getByLabel(/API key/)).toBeVisible();
	await expect(m.getByRole('button', { name: 'Apply fix' })).toBeDisabled();
});

test('the preview table never scrolls the page sideways on a phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await stub(page, { key: true, recorded: false });
	const m = await openManaged(page);
	await m.getByRole('button', { name: 'Apply fix' }).click();
	await expect(page.getByRole('dialog').locator('[data-section="preview"]')).toBeVisible();
	const overflow = await page.evaluate(() => {
		const el = document.querySelector('.sw-content') ?? document.documentElement;
		return el.scrollWidth - el.clientWidth;
	});
	expect(overflow).toBeLessThanOrEqual(1);
});

test('the key help returns focus to its trigger after Escape or Done', async ({ page, consoleErrors }) => {
	await stub(page, { key: false, recorded: false });
	const m = await openManaged(page);
	const help = m.getByRole('button', { name: 'How?' });
	const dialog = page.getByRole('dialog', { name: 'Create a Full Admin key' });

	await help.click();
	await expect(dialog).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	await expect(help).toBeFocused();

	await help.click();
	await dialog.getByRole('button', { name: 'Done' }).click();
	await expect(dialog).toBeHidden();
	await expect(help).toBeFocused();
	expect(consoleErrors).toEqual([]);
});
