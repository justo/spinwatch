import { describe, expect, test } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FleetPower, FleetPowerDrive, PowerBin } from '@spinwatch/shared';
import type { Disk } from '../../api';
import { SystemPower, systemTotals } from './SystemPower';

const disk = (id: number, pool: string | null, present = true) => ({ id, pool, present }) as Disk;

const bin = (avg: number | null, est: number | null): PowerBin => ({
	from: 0,
	to: 3600,
	seconds: { busy: 0, awake: 0, low_power: 0, standby: 0, unobserved: 0 },
	used_wh: avg,
	no_standby_wh: est,
	avg_w: avg,
	no_standby_avg_w: est,
	wakes: 0,
	by_state: {},
});

function drive(id: number, used: number | null, saved: number | null, day: PowerBin[] = []): FleetPowerDrive {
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
		day,
		typical: false,
	};
}

const fleet = (drives: FleetPowerDrive[]): FleetPower => ({ from: 0, to: 3600, drives });

describe('systemTotals', () => {
	test('sums priced drives by pool and leaves out unpriced and missing ones', () => {
		const disks = [disk(1, 'tank'), disk(2, 'tank'), disk(3, 'pool2'), disk(4, 'pool2'), disk(5, 'tank', false)];
		const t = systemTotals(
			disks,
			fleet([
				drive(1, 10, 30, [bin(2, 5), bin(null, null)]),
				drive(2, 20, 10, [bin(3, 4), bin(1, 1)]),
				drive(3, 5, 5),
				drive(4, null, null),
				drive(5, 100, 100),
			]),
		);
		expect(t).toMatchObject({
			drives: 3,
			used: 35,
			saved: 45,
			noStandby: 80,
			unpriced: 1,
			wakes: 4,
			nowW: 4,
			observedSeconds: 14_400,
		});
		expect(t.pools.map(p => [p.pool, p.drives, p.saved])).toEqual([
			['tank', 2, 40],
			['pool2', 1, 5],
		]);
		expect(t.day.map(b => [b.avg_w, b.no_standby_avg_w])).toEqual([
			[5, 9],
			[1, 1],
		]);
		expect(t.standbySeconds / t.observedSeconds).toBe(0.5);
	});

	test('marks current draw as partial when a present drive has no reading', () => {
		const t = systemTotals([disk(1, 'tank'), disk(2, 'tank')], fleet([drive(1, 10, 30)]));
		expect(t).toMatchObject({ nowW: 1, nowLowerBound: true, unpriced: 1 });
	});
});

describe('SystemPower', () => {
	test('shows the system saving, the per-pool split and what was left out', () => {
		render(
			<SystemPower
				disks={[disk(1, 'tank'), disk(2, 'pool2'), disk(3, 'pool2')]}
				fleet={{ ...fleet([{ ...drive(1, 10, 30), typical: true }, drive(2, 20, 10), drive(3, null, null)]), to: 7200 }}
				range="day"
				estimate
				defaultOpen
			/>,
		);
		const section = screen.getByRole('region', { name: 'System power' });
		expect(section).toHaveTextContent('40 Wh');
		expect(section).toHaveTextContent('57% below the no-standby estimate');
		expect(section).toHaveTextContent('20.0 W');
		expect(section).toHaveTextContent('includes typical-drive wattage');
		expect(section).toHaveClass('is-estimated');
		expect(within(section).getByText('≈ estimated')).toBeInTheDocument();
		expect(screen.getAllByRole('row')).toHaveLength(3);
		expect(section).toHaveTextContent('1 drive without complete power figures is left out');
	});

	test('is not marked estimated when estimate mode filled nothing in', () => {
		render(<SystemPower disks={[disk(1, 'tank')]} fleet={fleet([drive(1, 10, 30)])} range="day" estimate />);
		const section = screen.getByRole('region', { name: 'System power' });
		expect(section).not.toHaveClass('is-estimated');
		expect(screen.queryByText('≈ estimated')).toBeNull();
	});

	test('collapses to its header without the big figure, and remembers', async () => {
		const user = userEvent.setup();
		localStorage.removeItem('sw.power.systemOpen');
		const props = {
			disks: [disk(1, 'tank')],
			fleet: fleet([drive(1, 10, 30)]),
			range: 'day',
			estimate: false,
		} as const;
		const { unmount } = render(<SystemPower {...props} />);
		const toggle = screen.getByRole('button', { name: /System power/ });
		expect(toggle).toHaveAttribute('aria-expanded', 'false');
		expect(screen.queryByRole('img', { name: /System no-standby estimate/ })).toBeNull();
		expect(screen.getByRole('region', { name: 'System power' })).toHaveTextContent('30 Wh saved by standby');
		await user.click(toggle);
		expect(screen.getByRole('img', { name: /System no-standby estimate/ })).toBeInTheDocument();
		unmount();
		render(<SystemPower {...props} />);
		expect(screen.getByRole('button', { name: /System power/ })).toHaveAttribute('aria-expanded', 'true');
		localStorage.removeItem('sw.power.systemOpen');
	});

	test('says so when no drive has power figures', () => {
		render(
			<SystemPower
				disks={[disk(1, 'tank')]}
				fleet={fleet([drive(1, null, null)])}
				range="month"
				estimate={false}
				defaultOpen
			/>,
		);
		expect(screen.getByText(/system total is unknown/)).toBeInTheDocument();
	});
});
