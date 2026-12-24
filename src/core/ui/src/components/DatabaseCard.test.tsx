import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DatabaseCard } from './DatabaseCard';
import { AuthProvider } from '../hooks/useAuth';
import { api, auth as authApi } from '../api';
import { useStore } from '../store';

// happy-dom implements <dialog> state but not the top layer, so showModal is
// stubbed out; the component guards the call for exactly this reason.
beforeEach(() => {
	vi.restoreAllMocks();
	HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
		this.open = true;
	});
	HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
		this.open = false;
	});
	vi.spyOn(authApi, 'status').mockResolvedValue({ setup_required: false, authenticated: true, user: 'admin' });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function renderCard() {
	const view = render(
		<AuthProvider>
			<DatabaseCard />
		</AuthProvider>,
	);
	await waitFor(() => expect(authApi.status).toHaveBeenCalled());
	return view;
}

// The confirm button *inside* the open modal. Scoped to the dialog because the
// export modal's confirm shares its label ("Export") with the row button that
// opened it — an unscoped query matches both.
function confirmButton(label: string) {
	const dialog = document.querySelector('dialog') as HTMLDialogElement;
	return within(dialog).getByRole('button', { name: label });
}

describe('DatabaseCard — nothing fires without confirmation', () => {
	test('clicking Export opens a modal and does not export yet', async () => {
		const exportDb = vi.spyOn(api, 'exportDatabase');
		await renderCard();

		await userEvent.click(screen.getByRole('button', { name: 'Export' }));

		expect(screen.getByText('Export database?')).toBeTruthy();
		expect(exportDb).not.toHaveBeenCalled();
	});

	test('clicking Reset opens a modal and does not reset yet', async () => {
		const reset = vi.spyOn(api, 'resetDatabase');
		await renderCard();

		await userEvent.click(screen.getByRole('button', { name: 'Reset' }));

		expect(screen.getByText('Reset database?')).toBeTruthy();
		expect(screen.getByText(/restart the SpinWatch app in TrueNAS/)).toBeTruthy();
		expect(reset).not.toHaveBeenCalled();
	});

	test('clicking Import opens a modal and does not import yet', async () => {
		const importDb = vi.spyOn(api, 'importDatabase');
		await renderCard();

		await userEvent.click(screen.getByRole('button', { name: 'Import' }));

		expect(screen.getByText('Import database?')).toBeTruthy();
		expect(importDb).not.toHaveBeenCalled();
	});

	test('cancelling a reset leaves the database alone', async () => {
		const reset = vi.spyOn(api, 'resetDatabase');
		await renderCard();

		await userEvent.click(screen.getByRole('button', { name: 'Reset' }));
		await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(reset).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByText('Reset database?')).toBeNull());
	});
});

describe('DatabaseCard — confirming runs the operation', () => {
	test('confirming a reset calls the API', async () => {
		const reset = vi
			.spyOn(api, 'resetDatabase')
			.mockResolvedValue({ ok: true, tablesCleared: 17, backedUpTo: '/data/backups/pre-reset.db' });
		await renderCard();

		await userEvent.click(screen.getByRole('button', { name: 'Reset' }));
		await userEvent.click(confirmButton('Erase everything'));

		await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
	});

	test('confirming an export downloads the snapshot', async () => {
		// shouldAdvanceTime keeps userEvent's own waits working while still
		// letting the test jump forward to the deferred revoke.
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const blob = new Blob(['SQLite format 3\0'], { type: 'application/vnd.sqlite3' });
		vi.spyOn(api, 'exportDatabase').mockResolvedValue(blob);
		// jsdom/happy-dom have no object-URL implementation to speak of.
		URL.createObjectURL = vi.fn(() => 'blob:snapshot');
		URL.revokeObjectURL = vi.fn();

		await renderCard();
		await userEvent.click(screen.getByRole('button', { name: 'Export' }));
		expect(confirmButton('Export')).toBeDisabled();
		expect(screen.getByText(/does not contain secrets or the admin password/)).toBeTruthy();
		await userEvent.type(screen.getByLabelText('Admin password'), 'hunter22');
		await userEvent.click(confirmButton('Export'));

		await waitFor(() => expect(api.exportDatabase).toHaveBeenCalledWith('hunter22'));
		expect(URL.createObjectURL).toHaveBeenCalledWith(blob);
		await waitFor(() => expect(screen.getByText('Backup downloaded.')).toBeTruthy());

		// Must NOT be revoked inline: a.click() only queues the download, and
		// some browsers resolve the blob URL on a later task. Revoking
		// synchronously cancels the download while the UI claims it succeeded.
		expect(URL.revokeObjectURL).not.toHaveBeenCalled();
		vi.advanceTimersByTime(60_000);
		expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:snapshot');
	});

	test('Enter in the password field exports once a password is typed', async () => {
		const exportDb = vi.spyOn(api, 'exportDatabase').mockRejectedValue(new Error('wrong password'));
		await renderCard();
		await userEvent.click(screen.getByRole('button', { name: 'Export' }));
		const password = screen.getByLabelText('Admin password');

		await userEvent.type(password, '{Enter}');
		expect(exportDb).not.toHaveBeenCalled();

		await userEvent.type(password, 'hunter22{Enter}');
		await waitFor(() => expect(screen.getByText('wrong password')).toBeTruthy());
		expect(exportDb.mock.calls).toEqual([['hunter22']]);
	});

	test('import stays disabled until a file is chosen', async () => {
		const importDb = vi.spyOn(api, 'importDatabase');
		await renderCard();
		await userEvent.click(screen.getByRole('button', { name: 'Import' }));

		const confirm = confirmButton('Replace database') as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);

		await userEvent.click(confirm);
		expect(importDb).not.toHaveBeenCalled();
	});

	test('choosing a file enables import and uploads it on confirm', async () => {
		const importDb = vi
			.spyOn(api, 'importDatabase')
			.mockResolvedValue({ ok: true, tables: 17, rows: 42, schema: 21, backedUpTo: null });
		await renderCard();
		await userEvent.click(screen.getByRole('button', { name: 'Import' }));

		const file = new File(['SQLite format 3\0'], 'backup.db', { type: 'application/vnd.sqlite3' });
		const input = document.querySelector('input[type="file"]') as HTMLInputElement;
		await userEvent.upload(input, file);

		const confirm = confirmButton('Replace database') as HTMLButtonElement;
		await waitFor(() => expect(confirm.disabled).toBe(false));

		await userEvent.click(confirm);
		await waitFor(() => expect(importDb).toHaveBeenCalledWith(file));
	});
});

describe('DatabaseCard — unsaved Settings edits', () => {
	test('a reset drops them, a refused reset does not', async () => {
		const reset = vi.spyOn(api, 'resetDatabase').mockRejectedValueOnce(new Error('busy'));
		vi.spyOn(window.location, 'reload').mockImplementation(() => {});
		useStore.getState().setSettingsEdit('retention_days', '90');
		await renderCard();
		await userEvent.click(screen.getByRole('button', { name: 'Reset' }));
		await userEvent.click(confirmButton('Erase everything'));
		await screen.findByText('busy');
		expect(useStore.getState().settingsEdits).toEqual({ retention_days: '90' });

		reset.mockResolvedValue({ ok: true, tablesCleared: 1, backedUpTo: null });
		await userEvent.click(confirmButton('Erase everything'));
		await waitFor(() => expect(window.location.reload).toHaveBeenCalled());
		expect(useStore.getState().settingsEdits).toEqual({});
	});
});

describe('DatabaseCard — failure reporting', () => {
	test("shows the server's reason inside the modal and keeps it open", async () => {
		// The server's refusals are actionable, so they must reach the operator
		// verbatim rather than as a status code.
		vi.spyOn(api, 'importDatabase').mockRejectedValue(
			new Error('backup is from a newer SpinWatch (schema 30, this build supports 21). Upgrade before restoring'),
		);
		await renderCard();
		await userEvent.click(screen.getByRole('button', { name: 'Import' }));

		const file = new File(['SQLite format 3\0'], 'backup.db', { type: 'application/vnd.sqlite3' });
		await userEvent.upload(document.querySelector('input[type="file"]') as HTMLInputElement, file);
		await userEvent.click(confirmButton('Replace database'));

		await waitFor(() => expect(screen.getByText(/newer SpinWatch/)).toBeTruthy());
		// Still open, so the operator can pick a different file.
		expect(screen.getByText('Import database?')).toBeTruthy();
	});

	test('a failed reset does not claim success', async () => {
		vi.spyOn(api, 'resetDatabase').mockRejectedValue(new Error('another database maintenance operation is running'));
		await renderCard();

		await userEvent.click(screen.getByRole('button', { name: 'Reset' }));
		await userEvent.click(confirmButton('Erase everything'));

		await waitFor(() => expect(screen.getByText(/another database maintenance operation/)).toBeTruthy());
	});
});
