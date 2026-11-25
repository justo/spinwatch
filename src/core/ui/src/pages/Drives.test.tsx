import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { DrivePower, FleetPower, PowerBin } from '@spinwatch/shared';
import { useStore } from '../store';
import Drives from './Drives';
import { api } from '../api';
import type { Disk } from '../api';
import { GENERIC_PROFILE } from '../test/profileFixture';

const NOW = Math.floor(Date.now() / 1000);

function disk(p: Partial<Disk> = {}): Disk {
	return {
		id: 1,
		device: '/dev/sda',
		label: 'tank-1',
		pool: 'tank',
		model: 'MODEL-A',
		serial: 'SERIAL123',
		spec_id: null,
		current_raw_state: 'STANDBY_Z',
		current_tier: 'sleep',
		last_state_change: NOW - 3600,
		last_seen_at: NOW,
		present: true,
		wake_count_24h: 3,
		wake_count_7d: 9,
		profile: GENERIC_PROFILE,
		...p,
	};
}

function bin(from: number, to: number, p: Partial<PowerBin> = {}): PowerBin {
	return {
		from,
		to,
		seconds: { busy: 0, awake: 0, low_power: 0, standby: to - from, unobserved: 0 },
		used_wh: 1,
		no_standby_wh: 4,
		avg_w: 1,
		no_standby_avg_w: 4,
		wakes: 0,
		...p,
	};
}

function drivePower(diskId: number, p: Partial<DrivePower> = {}): DrivePower {
	const from = NOW - 86_400;
	return {
		disk_id: diskId,
		from,
		to: NOW,
		wattage_source: 'datasheet',
		levels: [
			{ state: 'IDLE', watts: 4, used: true },
			{ state: 'STANDBY_Z', watts: 1, used: true },
			{ state: 'ACTIVE', watts: 7, used: false },
		],
		now: { reading: 'STANDBY_Z', since: NOW - 3600, watts: 1, lower_bound: false },
		totals: {
			observed_seconds: 86_400,
			unobserved_seconds: 0,
			busy_seconds: 0,
			standby_seconds: 43_200,
			standby_periods: 3,
			longest_standby_seconds: 7200,
			wakes: 2,
			used_wh: 60,
			no_standby_wh: 96,
			saved_wh: 36,
			saved_pct: 0.375,
			avg_w: 2.5,
			timer_tail: null,
			unpriced: [],
			caveats: [],
		},
		states: [],
		bins: [bin(from, from + 43_200), bin(from + 43_200, NOW, { wakes: 2 })],
		...p,
	};
}

function fleet(ids: number[], saved: (number | null)[] = []): FleetPower {
	return {
		from: NOW - 86_400,
		to: NOW,
		drives: ids.map((id, i) => ({
			disk_id: id,
			now: { reading: 'STANDBY_Z', since: null, watts: 1, lower_bound: false },
			totals: {
				used_wh: 10,
				saved_wh: saved[i] === undefined ? 5 : saved[i]!,
				no_standby_wh: 15,
				standby_seconds: 100,
				observed_seconds: 200,
				wakes: 1,
				caveats: [],
			},
			day: [],
		})),
	};
}

function mockApi(disks: Disk[], f?: FleetPower) {
	vi.spyOn(api, 'getDisks').mockResolvedValue(disks);
	vi.spyOn(api, 'getFleetPower').mockResolvedValue(f ?? fleet(disks.map(d => d.id)));
	const power = vi.spyOn(api, 'getDrivePower').mockImplementation(async id => drivePower(id));
	vi.spyOn(api, 'getEvents').mockResolvedValue([]);
	vi.spyOn(api, 'getActivity').mockResolvedValue([]);
	return { power };
}

function renderAt(path = '/drives') {
	return render(
		<MemoryRouter initialEntries={[path]}>
			<Routes>
				<Route path="/drives" element={<Drives />} />
				<Route path="/drives/:id" element={<Drives />} />
			</Routes>
		</MemoryRouter>,
	);
}

const fleetStrip = () => within(screen.getByRole('region', { name: 'All drives' }));
const summary = () => within(screen.getByRole('group', { name: 'All drives summary' }));

beforeEach(() => {
	vi.restoreAllMocks();
	useStore.getState().setDrives([]);
});

describe('the fleet strip', () => {
	test('names every tier the server can store', async () => {
		mockApi([
			disk({ id: 1, label: 'a', current_tier: 'spinning' }),
			disk({ id: 2, label: 'b', current_tier: 'low_power' }),
			disk({ id: 3, label: 'c', current_tier: 'sleep' }),
			disk({ id: 4, label: 'd', current_tier: 'unreadable' }),
			disk({ id: 5, label: 'e', current_tier: 'unsupported' }),
			disk({ id: 6, label: 'f', current_tier: null, current_raw_state: null }),
		]);
		renderAt();
		await waitFor(() => expect(fleetStrip().getByText(/spinning/)).toBeInTheDocument());
		for (const word of ['low power', 'standby', 'unreadable', 'not supported', 'no reading']) {
			expect(fleetStrip().getByText(new RegExp(word))).toBeInTheDocument();
		}
	});

	// #286: an absent drive keeps its last tier in the database.
	test('a drive the probe no longer reports reads as missing, not as its last state', async () => {
		mockApi([disk({ id: 1, current_tier: 'spinning', present: false })]);
		renderAt();
		await waitFor(() => expect(fleetStrip().getByText(/missing/)).toBeInTheDocument());
		expect(fleetStrip().queryByText(/spinning/)).not.toBeInTheDocument();
	});

	test('the summary counts what is missing alongside the total', async () => {
		mockApi([disk({ id: 1 }), disk({ id: 2, label: 'tank-2', present: false })]);
		renderAt();
		await screen.findByRole('group', { name: 'All drives summary' });
		expect(summary().getByText('2').closest('span')).toHaveTextContent('2 drives · 1 missing');
	});

	test('tiles group by pool and show saved energy, or a dash when it cannot be priced', async () => {
		const disks = [disk({ id: 1, label: 'a' }), disk({ id: 2, label: 'b', pool: 'backup' })];
		mockApi(disks, fleet([1, 2], [12, null]));
		renderAt();
		await waitFor(() => expect(fleetStrip().getByText('12 Wh saved')).toBeInTheDocument());
		expect(fleetStrip().getByText('tank')).toBeInTheDocument();
		expect(fleetStrip().getByText('backup')).toBeInTheDocument();
		const b = fleetStrip().getByRole('button', { name: /^b/ });
		expect(within(b).getAllByText('—').length).toBeGreaterThan(0);
	});

	test('summary totals read as a dash when no drive has a figure', async () => {
		mockApi([disk({ id: 1 })], fleet([1], [null]));
		renderAt();
		await screen.findByRole('group', { name: 'All drives summary' });
		await waitFor(() =>
			expect(
				summary()
					.getByText(/saved by standby/)
					.querySelector('b'),
			).toHaveTextContent('—'),
		);
	});
});

describe('selecting a drive', () => {
	test('the first drive is shown by default, and a tile selects another', async () => {
		const { power } = mockApi([disk({ id: 1, label: 'a' }), disk({ id: 2, label: 'b' })]);
		renderAt();
		await screen.findByRole('heading', { name: 'a' });
		await userEvent.click(fleetStrip().getByRole('button', { name: /^b/ }));
		expect(await screen.findByRole('heading', { name: 'b' })).toBeInTheDocument();
		await waitFor(() => expect(power).toHaveBeenLastCalledWith(2, expect.anything(), expect.anything()));
	});

	test('the header names the drive’s vdev beside its pool', async () => {
		mockApi([disk({ vdev_class: 'data', vdev_group: 'raidz2-0' })]);
		renderAt();
		const head = (await screen.findByRole('heading', { name: 'tank-1' })).closest('.sw-dd__head')!;
		expect(head).toHaveTextContent('pool tank · raidz2-0');
	});

	test('the URL names the drive', async () => {
		mockApi([disk({ id: 1, label: 'a' }), disk({ id: 2, label: 'b' })]);
		renderAt('/drives/2');
		expect(await screen.findByRole('heading', { name: 'b' })).toBeInTheDocument();
	});

	test('the range switch refetches with daily bins', async () => {
		const { power } = mockApi([disk()]);
		renderAt();
		await screen.findByRole('heading', { name: 'tank-1' });
		await userEvent.click(screen.getByRole('radio', { name: 'Month' }));
		await waitFor(() =>
			expect(power).toHaveBeenLastCalledWith(1, expect.objectContaining({ bin: 'day' }), expect.anything()),
		);
		expect(screen.getByRole('radio', { name: 'Month' })).toHaveAttribute('aria-checked', 'true');
	});

	test('the timeline shows standby share, wakes and only the power levels used', async () => {
		mockApi([disk()]);
		renderAt();
		await screen.findByText('5-min bins');
		expect(screen.getByText('50%')).toBeInTheDocument();
		expect(screen.getByText('2 in range')).toBeInTheDocument();
		expect(screen.getByText('STANDBY_Z').parentElement).toHaveClass('is-current');
		expect(screen.queryByText('ACTIVE')).not.toBeInTheDocument();
	});
});

describe('live updates (#528)', () => {
	test('a state change over SSE shows without a reload', async () => {
		mockApi([disk({ id: 1, current_tier: 'sleep' })]);
		useStore.getState().setDrives([disk({ id: 1, current_tier: 'sleep' })]);
		renderAt();
		await waitFor(() => expect(fleetStrip().getByText(/standby/)).toBeInTheDocument());
		act(() => useStore.getState().updateDrive({ id: 1, current_tier: 'spinning' }));
		expect(await fleetStrip().findByText(/spinning/)).toBeInTheDocument();
	});

	test('a drive pulled since the app loaded reads as missing', async () => {
		useStore.getState().setDrives([disk({ id: 1, present: true, current_tier: 'spinning' })]);
		mockApi([disk({ id: 1, present: false, current_tier: 'spinning' })]);
		renderAt();
		await screen.findByRole('region', { name: 'All drives' });
		expect(await fleetStrip().findByText(/missing/)).toBeInTheDocument();
	});
});
