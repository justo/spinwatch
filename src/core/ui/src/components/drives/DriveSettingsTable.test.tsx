import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { makeDisk } from '../../test/diskFixture';
import { DriveSettingsTable } from './DriveSettingsTable';

test('compares the TrueNAS settings by pool and device, independent of the observed power state', () => {
	render(
		<MemoryRouter>
			<DriveSettingsTable
				disks={[
					makeDisk({ id: 1, device: '/dev/sda', pool: null, present: false, hdd_standby: null }),
					makeDisk({ id: 2, device: '/dev/sdc', hdd_standby: '30', adv_power_mgmt: '128' }),
					makeDisk({
						id: 3,
						device: '/dev/sdb',
						label: 'tank-1',
						hdd_standby: 'ALWAYS ON',
						adv_power_mgmt: 'DISABLED',
						current_tier: 'sleep',
					}),
				]}
			/>
		</MemoryRouter>,
	);
	const table = within(screen.getByRole('table', { name: 'TrueNAS drive settings' }));
	expect(table.getAllByRole('columnheader').map(h => h.textContent)).toEqual(['Drive', 'Pool', 'HDD Standby', 'APM']);
	expect(table.getAllByRole('rowheader').map(h => h.textContent)).toEqual(['sdb tank-1', 'sdc', 'sda (not reported)']);
	expect(table.getByRole('link', { name: 'sdb' })).toHaveAttribute('href', '/power/drives/3');
	expect(table.getAllByRole('cell').map(c => c.textContent)).toEqual([
		'tank',
		'Always On',
		'Disabled',
		'tank',
		'30 min',
		'128',
		'Unknown',
		'Unknown',
		'Unknown',
	]);
	expect(screen.getByText(/Storage → Disks → Edit in TrueNAS/)).toBeInTheDocument();
	expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
	expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
	expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
