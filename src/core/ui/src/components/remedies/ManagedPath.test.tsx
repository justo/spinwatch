import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ManagedPreview, RemedyActionResult, RemedyView } from '@spinwatch/shared';
import { ManagedPath } from './ManagedPath';
import { ROOT_WARNING } from './WriteKeyControls';
import { remedyFixture } from '../../test/remedyFixture';
import { api } from '../../api';

const KEYED: RemedyView['managed'] = {
	available: true,
	reason: '',
	key: { configured: true, username: 'swremedy', updated_at: 1 },
	platform_key_writes: false,
	recorded: null,
	can_undo: false,
};

const PREVIEW: ManagedPreview = {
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

const result = (o: Partial<RemedyActionResult> = {}): RemedyActionResult => ({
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

function show(
	managed: Partial<RemedyView['managed']> = {},
	state: RemedyView['status']['state'] = 'not_applied',
	extra: Partial<RemedyView['status']> = {},
) {
	const onChanged = vi.fn();
	const status = { state, summary: '', facts: [], in_effect: null, confirmed: false, ...extra };
	const view = render(
		<ManagedPath remedy={remedyFixture({ managed: { ...KEYED, ...managed }, status })} onChanged={onChanged} />,
	);
	return { ...view, onChanged };
}

// happy-dom has <dialog> state but no top layer, so showModal is stubbed.
beforeEach(() => {
	vi.restoreAllMocks();
	HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
		this.open = true;
	});
	HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
		this.open = false;
	});
});

const inDialog = async (name: string) => {
	await waitFor(() => expect(document.querySelector('dialog')).not.toBeNull());
	return within(document.querySelector('dialog') as HTMLElement).getByRole('button', { name });
};

describe('the write key', () => {
	test('warns about root before a key is saved, and while one is stored', () => {
		const { container, unmount } = show({ key: { configured: false }, available: false });
		expect(container.querySelector('[data-warning="root"]')).toHaveTextContent(ROOT_WARNING);
		expect(screen.getByLabelText(/API key/)).toHaveAttribute('type', 'password');
		unmount();
		const stored = show();
		expect(stored.container.querySelector('[data-warning="root"]')).toHaveTextContent('change anything on your NAS');
		expect(screen.getByText(/swremedy/)).toBeInTheDocument();
	});

	test('the warnings are a plain list under the actions: the root key, and that the fix outlives the app', () => {
		const { container } = show();
		const list = container.querySelector('[data-section="warnings"]') as HTMLElement;
		expect(list.tagName).toBe('UL');
		expect(list.previousElementSibling).toHaveClass('sw-remedy__actions');
		expect(list.querySelector('[data-warning="root"]')).toHaveTextContent(ROOT_WARNING);
		expect(list.querySelector('[data-section="outlives"]')).toHaveTextContent('leaves this fix in place');
		expect(container.querySelector('.sw-remedy__text--warn')).toBeNull();
	});

	test.each(['25.10.7', '27.0.0'])('"How?" asks for a Full Admin key on %s, and Done closes it', async nas => {
		const remedy = remedyFixture({ managed: { ...KEYED, key: { configured: false }, available: false } });
		render(<ManagedPath remedy={{ ...remedy, version: { ...remedy.version, nas } }} onChanged={vi.fn()} />);
		expect(screen.getByLabelText('API key (Full Admin)')).toHaveAttribute('type', 'password');
		await userEvent.click(screen.getByRole('button', { name: 'How?' }));
		const done = await inDialog('Done');
		const dialog = document.querySelector('dialog') as HTMLElement;
		expect(dialog.closest('[data-warning="root"]')).toBeNull();
		expect(dialog).toHaveTextContent('Create a Full Admin key');
		expect(dialog).toHaveTextContent('My API Keys');
		expect(dialog).not.toHaveTextContent(/Privileges|System Cron Write/);
		expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
		expect(within(dialog).queryByRole('button', { name: 'Cancel' })).toBeNull();
		await userEvent.click(done);
		await waitFor(() => expect(document.querySelector('dialog')).toBeNull());
		expect(HTMLDialogElement.prototype.close).toHaveBeenCalled();
	});

	test('an admin connection key asks for no write key and warns about none', () => {
		const { container } = show({ key: { configured: false }, platform_key_writes: true });
		expect(screen.queryByLabelText(/API key/)).toBeNull();
		expect(screen.queryByRole('button', { name: 'How?' })).toBeNull();
		expect(container.querySelector('[data-warning="root"]')).toBeNull();
		expect(screen.getByRole('button', { name: 'Apply fix' })).toBeEnabled();
	});

	test.each([false, true])(
		'a leftover write key is identified and deletable with an admin connection (applied %s)',
		applied => {
			const { container } = show(
				{
					key: { configured: true, username: 'swremedy', updated_at: 1 },
					platform_key_writes: true,
					recorded: applied ? { init_ids: [1], cron_ids: [3], applied_at: 1 } : null,
					can_undo: applied,
				},
				applied ? 'applied_by_spinwatch' : 'not_applied',
			);
			expect(screen.getByText('swremedy')).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Delete key' })).toBeEnabled();
			expect(container.querySelector('[data-warning="root"]')).not.toBeNull();
			expect(screen.getByText(/Not needed while the connection key is Full Admin/)).toBeInTheDocument();
		},
	);

	test('with an admin connection key, an applied fix is removable without a write key', () => {
		show(
			{
				key: { configured: false },
				platform_key_writes: true,
				recorded: { init_ids: [1], cron_ids: [3], applied_at: 1 },
				can_undo: true,
			},
			'applied_by_spinwatch',
		);
		expect(screen.getByRole('button', { name: 'Remove fix' })).toBeEnabled();
		expect(screen.queryByRole('button', { name: 'Delete key' })).toBeNull();
	});

	test('saving says what the probe said when the key is refused', async () => {
		vi.spyOn(api, 'saveRemedyWriteKey').mockRejectedValue(new Error('the key’s user is not a Full Admin'));
		const { onChanged } = show({ key: { configured: false }, available: false });
		await userEvent.type(screen.getByLabelText(/TrueNAS user/), 'swremedy');
		await userEvent.type(screen.getByLabelText(/API key/), '7-secret');
		await userEvent.click(screen.getByRole('button', { name: 'Check and save' }));
		expect(await screen.findByRole('alert')).toHaveTextContent('is not a Full Admin');
		expect(onChanged).not.toHaveBeenCalled();
	});

	test('delete asks once, then removes it', async () => {
		const del = vi.spyOn(api, 'deleteRemedyWriteKey').mockResolvedValue({ configured: false });
		const { onChanged } = show();
		await userEvent.click(screen.getByRole('button', { name: 'Delete key' }));
		expect(del).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole('button', { name: 'Delete it now' }));
		expect(del).toHaveBeenCalledOnce();
		await waitFor(() => expect(onChanged).toHaveBeenCalled());
	});
});

describe('apply', () => {
	test('shows every entry exactly before anything can be applied', async () => {
		vi.spyOn(api, 'getRemedyPreview').mockResolvedValue(PREVIEW);
		const { container } = show();
		await userEvent.click(screen.getByRole('button', { name: 'Apply fix' }));
		const table = (await screen.findByRole('table')) as HTMLElement;
		expect(within(table).getByText('modprobe -r drivetemp')).toBeInTheDocument();
		expect(within(table).getByText('0 * * * 1-6')).toBeInTheDocument();
		expect(within(table).getByText(PREVIEW.plan.cron_jobs[0]!.command)).toBeInTheDocument();
		expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
	});

	test('warns that removing or stopping SpinWatch leaves the fix in place (#485)', async () => {
		vi.spyOn(api, 'getRemedyPreview').mockResolvedValue(PREVIEW);
		const { container } = show();
		await userEvent.click(screen.getByRole('button', { name: 'Apply fix' }));
		await inDialog('Apply fix');
		const warning = container.querySelector('[data-section="outlives-warning"]') as HTMLElement;
		expect(warning).toHaveTextContent('Stopping or uninstalling SpinWatch leaves this fix in place.');
	});

	test('cancel closes the preview without applying', async () => {
		vi.spyOn(api, 'getRemedyPreview').mockResolvedValue(PREVIEW);
		const apply = vi.spyOn(api, 'applyRemedy');
		show();
		await userEvent.click(screen.getByRole('button', { name: 'Apply fix' }));
		await userEvent.click(await inDialog('Cancel'));
		expect(document.querySelector('dialog')).toBeNull();
		expect(apply).not.toHaveBeenCalled();
	});

	test('confirming the dialog sends the previewed fingerprint', async () => {
		vi.spyOn(api, 'getRemedyPreview').mockResolvedValue(PREVIEW);
		const apply = vi.spyOn(api, 'applyRemedy').mockResolvedValue(result());
		const { onChanged } = show();
		await userEvent.click(screen.getByRole('button', { name: 'Apply fix' }));
		expect(api.applyRemedy).not.toHaveBeenCalled();
		await userEvent.click(await inDialog('Apply fix'));
		expect(apply).toHaveBeenCalledWith('truenas-spindown', 'sha256:abc');
		expect(await screen.findByRole('status')).toHaveTextContent('applied');
		expect(onChanged).toHaveBeenCalled();
	});

	test('a refused apply says why and names the entries in the way', async () => {
		vi.spyOn(api, 'getRemedyPreview').mockResolvedValue(PREVIEW);
		vi.spyOn(api, 'applyRemedy').mockResolvedValue(
			result({
				ok: false,
				code: 'drift',
				message: 'SpinWatch-tagged entries already exist and differ from the plan; nothing was changed',
				refused: [{ kind: 'cron_job', id: 7, reason: 'tagged but differs from the plan' }],
			}),
		);
		show();
		await userEvent.click(screen.getByRole('button', { name: 'Apply fix' }));
		await userEvent.click(await inDialog('Apply fix'));
		const status = await screen.findByRole('status');
		expect(status).toHaveAttribute('data-outcome', 'drift');
		expect(status).toHaveTextContent('Cron job 7: tagged but differs from the plan');
	});

	test('unavailable says why, and offers no preview', () => {
		show({ available: false, reason: 'Needs the NAS’s TrueNAS release, which SpinWatch could not read.' });
		expect(screen.getByRole('button', { name: 'Apply fix' })).toBeDisabled();
		expect(screen.getByText(/could not read/)).toBeInTheDocument();
	});
});

describe('undo', () => {
	const recorded = { init_ids: [1], cron_ids: [3, 4], applied_at: 1 };

	test('offered for recorded entries, behind a confirm dialog', async () => {
		const undo = vi
			.spyOn(api, 'undoRemedy')
			.mockResolvedValue(result({ message: 'removed', init_ids: [], cron_ids: [] }));
		show({ recorded, can_undo: true });
		expect(screen.getByText(/SpinWatch is managing this fix/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole('button', { name: 'Remove fix' }));
		expect(undo).not.toHaveBeenCalled();
		await userEvent.click(await inDialog('Remove fix'));
		expect(undo).toHaveBeenCalledWith('truenas-spindown');
		expect(await screen.findByRole('status')).toHaveTextContent('removed');
	});

	test('an applied managed fix offers remove and delete key, with a root warning and no apply', () => {
		const { container } = show({ recorded, can_undo: true }, 'applied_by_spinwatch', {
			in_effect: true,
			confirmed: true,
		});
		expect(screen.getByText('SpinWatch is managing this fix.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Remove fix' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Delete key' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /Apply fix/ })).toBeNull();
		expect(container.querySelector('[data-warning="root"]')).toHaveTextContent(ROOT_WARNING);
		expect(container.querySelector('[data-section="managed-active"] [data-icon="check"]')).not.toBeNull();
		expect(container.querySelectorAll('[data-section="warnings"] [data-icon="warning"]')).toHaveLength(2);
	});

	test.each([
		['awaiting the hourly run', { in_effect: false, confirmed: true }],
		['unconfirmed', { in_effect: true, confirmed: false }],
	])('no check while %s, matching the badge', (_, extra) => {
		const { container } = show({ recorded, can_undo: true }, 'applied_by_spinwatch', extra);
		expect(screen.getByText('SpinWatch is managing this fix.')).toBeInTheDocument();
		expect(container.querySelector('[data-section="managed-active"] [data-icon="check"]')).toBeNull();
	});

	test('a managed fix not fully in place offers re-apply', () => {
		show({ recorded, can_undo: true }, 'partial');
		expect(screen.getByText(/not fully in place/)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Re-apply fix' })).toBeEnabled();
	});

	test('explains why a recorded fix cannot be re-applied', () => {
		show({ recorded, can_undo: true, available: false, reason: 'This TrueNAS release is unverified.' }, 'partial');
		expect(screen.getByRole('button', { name: 'Re-apply fix' })).toBeDisabled();
		expect(screen.getByText('This TrueNAS release is unverified.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Remove fix' })).toBeEnabled();
	});

	test('without a key, says removing needs one', () => {
		show({ recorded, can_undo: false, key: { configured: false }, available: false });
		expect(screen.queryByRole('button', { name: 'Remove fix' })).toBeNull();
		expect(screen.getByText(/Removing it needs a Full Admin key/)).toBeInTheDocument();
	});
});
