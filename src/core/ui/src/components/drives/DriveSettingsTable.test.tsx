import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { DriveSettings, DriveSettingsList } from '@spinwatch/shared';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from '../../api';
import { DriveSettingsTable } from './DriveSettingsTable';

const drive = (name: string, p: Partial<DriveSettings> = {}): DriveSettings => ({
	disk_id: 1,
	pool: 'tank',
	identifier: `{serial}${name}`,
	name,
	serial: `SERIAL-${name}`,
	model: 'EXAMPLE-1',
	size: 4 * 2 ** 40,
	description: '',
	transfer_mode: 'Auto',
	rotation_rate: 7200,
	hdd_standby: '30',
	adv_power_mgmt: '127',
	...p,
});

const show = async (drives: DriveSettings[], locked: DriveSettingsList['locked'] = null) => {
	const get = vi.spyOn(api, 'getDriveSettings').mockResolvedValue({ drives, locked } as DriveSettingsList);
	render(
		<MemoryRouter>
			<DriveSettingsTable />
		</MemoryRouter>,
	);
	await screen.findByRole('table');
	return get;
};
const pick = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name });

afterEach(() => vi.restoreAllMocks());

test('sends only what changed, with the value it replaces', async () => {
	const get = await show([drive('sda'), drive('sdb', { adv_power_mgmt: '64' }), drive('sdc')]);
	expect(button('Save')).toBeDisabled();
	pick('APM, sdb', '127');
	pick('Description, sda', 'bay 1');
	expect(screen.getByText(/can wake it/)).toBeInTheDocument();

	const saved = [drive('sda', { description: 'bay 1' }), drive('sdb'), drive('sdc')];
	get.mockResolvedValue({ drives: saved, locked: null });
	const save = vi
		.spyOn(api, 'saveDriveSettings')
		.mockResolvedValue({ ok: true, code: 'ok', message: 'saved', disks: [] });
	fireEvent.click(button('Save'));
	expect(await screen.findByText('Saved in TrueNAS.')).toBeInTheDocument();
	expect(save).toHaveBeenCalledWith([
		{ identifier: '{serial}sda', expected: { description: '' }, set: { description: 'bay 1' } },
		{ identifier: '{serial}sdb', expected: { adv_power_mgmt: '64' }, set: { adv_power_mgmt: '127' } },
	]);
	await waitFor(() => expect(button('Save')).toBeDisabled());
});

test('cancel puts every value back', async () => {
	await show([drive('sda')]);
	pick('HDD Standby, sda', '60');
	fireEvent.click(button('Cancel'));
	expect(screen.getByLabelText('HDD Standby, sda')).toHaveValue('30');
	expect(button('Cancel')).toBeDisabled();
});

test('a drive that was not saved keeps its edit and says why', async () => {
	await show([drive('sda')]);
	pick('APM, sda', '64');
	const disks = [{ identifier: '{serial}sda', code: 'failed', message: 'no reply' }];
	vi.spyOn(api, 'saveDriveSettings').mockResolvedValue({
		ok: false,
		code: 'failed',
		message: 'nothing was saved',
		disks,
	});
	fireEvent.click(button('Save'));
	expect(await screen.findByText('sda was not saved: no reply')).toBeInTheDocument();
	expect(screen.getByRole('alert')).toHaveTextContent('Nothing was saved. The reasons are marked above.');
	expect(screen.getByLabelText('APM, sda')).toHaveValue('64');
	expect(button('Save')).toBeEnabled();
});

test('a conflict shows the value TrueNAS has now, not the edit', async () => {
	const get = await show([drive('sda')]);
	pick('APM, sda', '64');
	const disks = [{ identifier: '{serial}sda', code: 'conflict', message: 'x' }];
	vi.spyOn(api, 'saveDriveSettings').mockResolvedValue({
		ok: false,
		code: 'failed',
		message: 'nothing was saved',
		disks,
	});
	get.mockResolvedValue({ drives: [drive('sda', { adv_power_mgmt: '1' })], locked: null });
	fireEvent.click(button('Save'));
	expect(await screen.findByText(/changed in TrueNAS meanwhile/)).toBeInTheDocument();
	await waitFor(() => expect(screen.getByLabelText('APM, sda')).toHaveValue('1'));
	expect(button('Save')).toBeDisabled();
});

const okFor = (...names: string[]) => ({
	ok: true,
	code: 'ok',
	message: 'saved',
	disks: names.map(n => ({ identifier: `{serial}${n}`, code: 'ok', message: 'saved' })),
});

test('a saved edit is not sent again after TrueNAS changes the value back', async () => {
	const get = await show([drive('sda'), drive('sdb')]);
	const save = vi.spyOn(api, 'saveDriveSettings').mockResolvedValue(okFor('sda'));
	get.mockResolvedValue({ drives: [drive('sda', { adv_power_mgmt: '64' }), drive('sdb')], locked: null });
	pick('APM, sda', '64');
	fireEvent.click(button('Save'));
	await waitFor(() => expect(get).toHaveBeenCalledTimes(2));

	get.mockResolvedValue({ drives: [drive('sda'), drive('sdb', { description: 'bay 2' })], locked: null });
	save.mockResolvedValue(okFor('sdb'));
	pick('Description, sdb', 'bay 2');
	fireEvent.click(button('Save'));
	await waitFor(() => expect(screen.getByLabelText('APM, sda')).toHaveValue('127'));
	expect(button('Save')).toBeDisabled();
});

test('a saved edit reads as saved even when the table cannot be read again', async () => {
	const get = await show([drive('sda')]);
	vi.spyOn(api, 'saveDriveSettings').mockResolvedValue(okFor('sda'));
	get.mockRejectedValue(new Error('no answer'));
	pick('APM, sda', '64');
	fireEvent.click(button('Save'));
	expect(await screen.findByText(/no answer/)).toBeInTheDocument();
	expect(screen.getByLabelText('APM, sda')).toHaveValue('64');
	expect(button('Save')).toBeDisabled();
});

test('retrying a failed save still expects the value that was on screen when it was edited', async () => {
	const get = await show([drive('sda')]);
	const save = vi
		.spyOn(api, 'saveDriveSettings')
		.mockResolvedValue({ ok: false, code: 'busy', message: 'another change to TrueNAS is running', disks: [] });
	get.mockResolvedValue({ drives: [drive('sda', { adv_power_mgmt: '1' })], locked: null });
	pick('APM, sda', '64');
	fireEvent.click(button('Save'));
	await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(button('Save')).toBeEnabled());
	fireEvent.click(button('Save'));
	await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
	expect(save.mock.calls[1]![0]).toEqual([
		{ identifier: '{serial}sda', expected: { adv_power_mgmt: '127' }, set: { adv_power_mgmt: '64' } },
	]);
});

test('a save that may have gone through is not called unsaved', async () => {
	await show([drive('sda')]);
	const message = 'The probe did not answer, so some changes may have been saved: timeout';
	vi.spyOn(api, 'saveDriveSettings').mockResolvedValue({ ok: false, code: 'unconfirmed', message, disks: [] });
	pick('APM, sda', '64');
	fireEvent.click(button('Save'));
	expect((await screen.findByRole('alert')).textContent).toBe(message);
});

test('a table that locks with an edit pending shows what TrueNAS has', async () => {
	const get = await show([drive('sda')]);
	vi.spyOn(api, 'saveDriveSettings').mockResolvedValue({ ok: false, code: 'unavailable', message: 'x', disks: [] });
	get.mockResolvedValue({ drives: [drive('sda')], locked: { reason: 'Switched off.', path: '/settings' } });
	pick('APM, sda', '64');
	fireEvent.click(button('Save'));
	expect(await screen.findByText(/Switched off/)).toBeInTheDocument();
	expect(screen.getByText('127')).toBeInTheDocument();
});

test('without a way to write, the values are text and the reason is given', async () => {
	await show([drive('sda', { hdd_standby: 'ALWAYS ON' })], { reason: 'Needs a key.', path: '/changes' });
	expect(screen.getByText('Always On')).toBeInTheDocument();
	expect(screen.getByText(/Needs a key/)).toBeInTheDocument();
	expect(screen.getByRole('link', { name: 'Open System Patches' })).toHaveAttribute('href', '/changes');
	expect(screen.queryByRole('combobox')).toBeNull();
	expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});
