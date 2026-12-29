import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { DriveSettings, DriveSettingsList } from '@spinwatch/shared';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from '../../api';
import { differing } from './driveSettings';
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

test('a drive off its pool’s majority differs, and a pool with no majority differs throughout', () => {
	const row = (id: string, pool: string | null, value: string) => ({ id, pool, value });
	expect([...differing([row('a', 'p', '64'), row('b', 'p', '127'), row('c', 'p', '127')])]).toEqual(['a']);
	expect([...differing([row('a', 'p', '64'), row('b', 'p', '127')])]).toEqual(['a', 'b']);
	expect([...differing([row('a', 'p', '1'), row('b', 'q', '2'), row('c', null, '3'), row('d', null, '4')])]).toEqual(
		[],
	);
});

test('sends only what changed, with the value it replaces, and follows the edit in the marks', async () => {
	const get = await show([drive('sda'), drive('sdb', { adv_power_mgmt: '64' }), drive('sdc')]);
	expect(screen.getAllByText('Not the same across tank')).toHaveLength(1);
	expect(button('Save')).toBeDisabled();
	pick('APM, sdb', '127');
	pick('Description, sda', 'bay 1');
	expect(screen.queryByText('Not the same across tank')).toBeNull();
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
	expect(screen.getByRole('alert')).toHaveTextContent('nothing was saved');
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

test('without a way to write, the values are text and the reason is given', async () => {
	await show([drive('sda', { hdd_standby: 'ALWAYS ON' })], { reason: 'Needs a key.', path: '/changes' });
	expect(screen.getByText('Always On')).toBeInTheDocument();
	expect(screen.getByText(/Needs a key/)).toBeInTheDocument();
	expect(screen.getByRole('link', { name: 'Open System Patches' })).toHaveAttribute('href', '/changes');
	expect(screen.queryByRole('combobox')).toBeNull();
	expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});
