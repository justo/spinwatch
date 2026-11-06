import type { Page } from '@playwright/test';
import { test, expect, stubAuth } from './fixtures';
import { REMEDY } from './remedies';

// The managed path (#430) end to end in a real browser, against a stubbed API
// that changes as the server's would: key saved, preview, typed apply, undo.

const KEY = { configured: true, username: 'swremedy', updated_at: 1 };
const PREVIEW = {
	fingerprint: 'sha256:abc',
	plan: {
		remedy: 'truenas-spindown',
		init_scripts: [
			{
				command: 'modprobe -r drivetemp',
				when: 'POSTINIT',
				timeout: 60,
				comment: 'SpinWatch:truenas-spindown managed: boot',
			},
		],
		cron_jobs: [
			{
				command: '{ modprobe -r drivetemp; midclt call alert.block_source SMART 4000; }',
				description: 'SpinWatch:truenas-spindown managed: hourly',
				user: 'root',
				schedule: { minute: '0', hour: '*', dom: '*', month: '*', dow: '1-6' },
			},
		],
		run_after_apply: [0],
	},
};
const result = (o: Record<string, unknown>) => ({
	ok: true,
	code: 'ok',
	message: 'applied',
	init_ids: [1],
	cron_ids: [3],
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
						managed: {
							available: state.key,
							reason: state.key ? '' : 'Needs a TrueNAS API key with the SYSTEM_CRON_WRITE role, entered below.',
							key: state.key ? KEY : { configured: false },
							recorded: state.recorded ? { init_ids: [1], cron_ids: [3], applied_at: 1 } : null,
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
		return r.fulfill({ json: result({ message: 'undone', init_ids: [], cron_ids: [] }) });
	});
	return calls;
}

const managed = '[data-remedy="truenas-spindown"] [data-path="managed"]';

test('enter a key, preview, type apply, apply, then undo', async ({ page, consoleErrors }) => {
	const state: State = { key: false, recorded: false };
	const calls = await stub(page, state);
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	const m = page.locator(managed);

	await expect(m.locator('[data-warning="root"]')).toContainText('as root on your NAS');
	await expect(m.getByRole('button', { name: 'Preview the change' })).toBeDisabled();
	await m.getByLabel('TrueNAS user').fill('swremedy');
	await m.getByLabel(/API key/).fill('7-secret');
	await m.getByRole('button', { name: 'Check and save' }).click();
	await expect(m.getByText(/A write key for/)).toBeVisible();
	await expect(m.locator('[data-warning="root"]')).toBeVisible();

	await m.getByRole('button', { name: 'Preview the change' }).click();
	await expect(m.locator('[data-section="preview"] tbody tr')).toHaveCount(2);
	const apply = m.getByRole('button', { name: 'Apply' });
	await expect(apply).toBeDisabled();
	await m.getByLabel('Type apply to confirm').fill('apply');
	await apply.click();
	await expect(m.getByRole('status')).toContainText('applied');
	await expect(m.getByText(/SpinWatch created 2 TrueNAS entries/)).toBeVisible();

	await m.getByRole('button', { name: 'Undo' }).click();
	await m.getByLabel('Type undo to confirm').fill('undo');
	await m.getByRole('button', { name: 'Undo' }).last().click();
	await expect(m.getByRole('status')).toContainText('undone');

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
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	const m = page.locator(managed);
	await m.getByRole('button', { name: 'Preview the change' }).click();
	await m.getByLabel('Type apply to confirm').fill('apply');
	await m.getByRole('button', { name: 'Apply' }).click();
	await expect(m.getByRole('status')).toHaveAttribute('data-outcome', 'drift');
	await expect(m.getByRole('status')).toContainText('Cron job 7');

	await m.getByRole('button', { name: 'Delete key' }).click();
	await m.getByRole('button', { name: 'Delete it now' }).click();
	await expect(m.getByLabel(/API key/)).toBeVisible();
	await expect(m.getByRole('button', { name: 'Preview the change' })).toBeDisabled();
});

test('the preview table never scrolls the page sideways on a phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await stub(page, { key: true, recorded: false });
	await page.goto('/changes', { waitUntil: 'domcontentloaded' });
	const m = page.locator(managed);
	await m.getByRole('button', { name: 'Preview the change' }).click();
	await expect(m.locator('[data-section="preview"]')).toBeVisible();
	const overflow = await page.evaluate(() => {
		const el = document.querySelector('.sw-content') ?? document.documentElement;
		return el.scrollWidth - el.clientWidth;
	});
	expect(overflow).toBeLessThanOrEqual(1);
});
