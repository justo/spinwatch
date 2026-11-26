import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FleetPower, FleetPowerDrive } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { SystemPower, systemTotals } from './SystemPower';

const disk = (id: number, pool: string | null, present = true) => ({ id, pool, present }) as Disk;

function drive(id: number, used: number | null, saved: number | null): FleetPowerDrive {
	return {
		disk_id: id,
		now: { reading: 'STANDBY_Z', since: null, watts: 1, lower_bound: false },
		totals: {
			used_wh: used,
			saved_wh: saved,
			no_standby_wh: used === null || saved === null ? null : used + saved,
			standby_seconds: 1800,
			observed_seconds: 3600,
			wakes: 1,
			caveats: [],
		},
		day: [],
	};
}

const fleet = (drives: FleetPowerDrive[]): FleetPower => ({ from: 0, to: 3600, drives });

describe('systemTotals', () => {
	test('sums priced drives by pool and leaves out unpriced and missing ones', () => {
		const disks = [disk(1, 'tank'), disk(2, 'tank'), disk(3, 'pool2'), disk(4, 'pool2'), disk(5, 'tank', false)];
		const t = systemTotals(
			disks,
			fleet([drive(1, 10, 30), drive(2, 20, 10), drive(3, 5, 5), drive(4, null, null), drive(5, 100, 100)]),
		);
		expect(t).toMatchObject({
			drives: 3,
			used: 35,
			saved: 45,
			noStandby: 80,
			unpriced: 1,
		});
		expect(t.pools.map(p => [p.pool, p.drives, p.saved])).toEqual([
			['tank', 2, 40],
			['pool2', 1, 5],
		]);
	});

	test('counts a present drive without a fleet response in the exclusions', () => {
		const t = systemTotals([disk(1, 'tank'), disk(2, 'tank')], fleet([drive(1, 10, 30)]));
		expect(t).toMatchObject({ drives: 1, unpriced: 1 });
	});
});

describe('SystemPower', () => {
	test('shows system savings and marks only the pool figures that used typical wattage', () => {
		const estimated = drive(1, 10, 30);
		estimated.totals.typical = { saved: true, no_standby: true };
		render(
			<SystemPower
				disks={[disk(1, 'tank'), disk(2, 'pool2'), disk(3, 'pool2')]}
				fleet={fleet([estimated, drive(2, 20, 10), drive(3, null, null)])}
				range="day"
				defaultOpen
			/>,
		);
		const section = screen.getByRole('region', { name: 'System power' });
		expect(section).toHaveTextContent('40 Wh');
		expect(section).toHaveTextContent('57% below the no-standby estimate');
		expect(section).toHaveTextContent('includes typical-drive wattage');
		expect(section).toHaveClass('is-estimated');
		const rows = screen.getAllByRole('row');
		expect(rows).toHaveLength(3);
		const cell = (pool: string, label: string) =>
			rows.find(r => r.textContent?.startsWith(pool))!.querySelector(`[data-label="${label}"]`);
		expect(cell('tank', 'Estimated use')).not.toHaveClass('sw-dd__est-num');
		expect(cell('tank', 'No standby')).toHaveClass('sw-dd__est-num');
		expect(cell('tank', 'Saved')).toHaveClass('sw-dd__est-num');
		expect(cell('pool2', 'Saved')).not.toHaveClass('sw-dd__est-num');
		expect(section).toHaveTextContent('1 drive without complete power figures is left out');
	});

	test('is not marked estimated when estimate mode filled nothing in', () => {
		render(<SystemPower disks={[disk(1, 'tank')]} fleet={fleet([drive(1, 10, 30)])} range="day" />);
		const section = screen.getByRole('region', { name: 'System power' });
		expect(section).not.toHaveClass('is-estimated');
	});

	test('collapses to its header without the big figure, and remembers', async () => {
		const user = userEvent.setup();
		localStorage.removeItem('sw.power.systemOpen');
		const props = {
			disks: [disk(1, 'tank'), disk(2, 'tank'), disk(3, 'tank', false)],
			fleet: fleet([drive(1, 10, 30)]),
			range: 'day' as const,
		};
		const { unmount } = render(<SystemPower {...props} />);
		const toggle = screen.getByRole('button', { name: /System power/ });
		expect(toggle).toHaveAttribute('aria-expanded', 'false');
		expect(screen.queryByRole('img', { name: /System no-standby estimate/ })).toBeNull();
		expect(screen.getByRole('region', { name: 'System power' })).toHaveTextContent(
			'30 Wh saved by standby · 75% below no-standby · 1 of 2 present drives',
		);
		await user.click(toggle);
		expect(screen.getByRole('img', { name: /System no-standby estimate/ })).toBeInTheDocument();
		unmount();
		render(<SystemPower {...props} />);
		expect(screen.getByRole('button', { name: /System power/ })).toHaveAttribute('aria-expanded', 'true');
		localStorage.removeItem('sw.power.systemOpen');
	});

	test('says so when no drive has power figures', () => {
		render(<SystemPower disks={[disk(1, 'tank')]} fleet={fleet([drive(1, null, null)])} range="month" defaultOpen />);
		expect(screen.getByText(/system total is unknown/)).toBeInTheDocument();
	});

	test('shows the comparison as bounded when busy time was priced at idle', () => {
		const pricedAtIdle = drive(1, 499, 1);
		pricedAtIdle.totals.caveats = ['busy_unmeasured'];
		render(<SystemPower disks={[disk(1, 'tank')]} fleet={fleet([pricedAtIdle])} range="day" defaultOpen />);
		const section = screen.getByRole('region', { name: 'System power' });
		expect(section).toHaveTextContent('≤ 1% below the no-standby estimate');
		expect(screen.getByRole('img')).toHaveAccessibleName('System no-standby estimate ≥ 500 Wh, estimated use ≥ 499 Wh');
		expect(section).toHaveTextContent('energy are lower bounds');
	});
});
