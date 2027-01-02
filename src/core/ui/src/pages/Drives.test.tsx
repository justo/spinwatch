import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import type { DrivePower, FleetPower, PowerBin } from '@spinwatch/shared';
import { useStore } from '../store';
import Drives, { LegacyPowerRedirect } from './Drives';
import { api } from '../api';
import type { ActivityItemDTO, Disk, WakeEvent } from '../api';
import { GENERIC_PROFILE } from '../test/profileFixture';
import { IoAttribution } from '../components/drives/IoAttribution';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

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
		by_state: { STANDBY_Z: to - from },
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
			baseline: { state: 'IDLE', watts: 4 },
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
	vi.spyOn(api, 'getMemberships').mockResolvedValue(
		disks.map(d => ({ id: d.id, disk_id: d.id, pool: d.pool ?? '', device: d.device, joined_at: 0, left_at: null })),
	);
	vi.spyOn(api, 'getDriveIo').mockResolvedValue({
		pool: 'tank',
		from: NOW - 86_400,
		to: NOW,
		edges: [NOW - 86_400, NOW - 43_200, NOW],
		processes: [
			{
				key: 'i:3',
				name: 'rsync',
				identity_id: 3,
				active_seconds: 600,
				reads: 10,
				writes: 0,
				sessions: 2,
				wakes: 1,
				read_misses: 1,
				likely_writers: 0,
				txg_contributors: 0,
				last_seen: NOW - 100,
				bins: [0, 600],
			},
		],
		others: { processes: 4, active_seconds: 30, wakes: 0 },
	});
	vi.spyOn(api, 'getDisk').mockImplementation(async id => disks.find(d => d.id === id)!);
	vi.spyOn(api, 'getInspection').mockResolvedValue({ generated_at: 0, recording: true, coverage_24h: 1, pools: [] });
	return { power };
}

function Navigation() {
	const { pathname, search } = useLocation();
	const navigate = useNavigate();
	return (
		<>
			<output data-testid="location">
				{pathname}
				{search}
			</output>
			<button onClick={() => navigate(-1)}>Back</button>
			<button onClick={() => navigate(1)}>Forward</button>
		</>
	);
}

function renderAt(path = '/power') {
	return render(
		<MemoryRouter initialEntries={[path]}>
			<Navigation />
			<Routes>
				<Route path="/power" element={<Drives />} />
				<Route path="/power/drives/:id" element={<Drives />} />
				<Route path="/drives/:id?" element={<LegacyPowerRedirect />} />
			</Routes>
		</MemoryRouter>,
	);
}

const fleetStrip = () => within(screen.getByRole('region', { name: 'All drives' }));
const summary = () => within(screen.getByRole('group', { name: 'All drives summary' }));

beforeEach(() => {
	vi.restoreAllMocks();
	useStore.getState().setDrives([]);
	useStore.setState({ latestWakeEvent: null });
});

describe('choices this browser remembers', () => {
	const estimateSwitch = () => screen.findByRole('switch', { name: 'Estimate mode' });
	const range = (name: string) => screen.findByRole('radio', { name });

	test('estimate mode and the range survive a later visit to the plain page', async () => {
		mockApi([disk()]);
		const first = renderAt();
		await userEvent.click(await estimateSwitch());
		await userEvent.click(await range('Month'));
		first.unmount();

		const second = renderAt();
		expect(await estimateSwitch()).toBeChecked();
		expect(await range('Month')).toBeChecked();
		await waitFor(() =>
			expect(api.getFleetPower).toHaveBeenLastCalledWith(expect.objectContaining({ estimate: '1' }), expect.anything()),
		);
		await userEvent.click(await estimateSwitch());
		await userEvent.click(await range('Last 24 h'));
		second.unmount();

		renderAt();
		expect(await estimateSwitch()).not.toBeChecked();
		expect(await range('Last 24 h')).toBeChecked();
	});

	test.each(['/power?range=24h&estimate=0', '/drives?range=day&estimate=0'])(
		'%s wins over them and does not replace them',
		async path => {
			localStorage.setItem('spinwatch:range:power', '"year"');
			localStorage.setItem('spinwatch:estimate', 'true');
			mockApi([disk()]);
			const link = renderAt(path);
			expect(await estimateSwitch()).not.toBeChecked();
			expect(await range('Last 24 h')).toBeChecked();
			link.unmount();

			renderAt();
			expect(await estimateSwitch()).toBeChecked();
			expect(await range('Year')).toBeChecked();
		},
	);

	test('Back from a newly picked range returns to the one shown before', async () => {
		mockApi([disk()]);
		renderAt();
		await userEvent.click(await range('Month'));
		await userEvent.click(screen.getByRole('button', { name: 'Back' }));
		expect(await range('Last 24 h')).toBeChecked();
		await userEvent.click(screen.getByRole('button', { name: 'Forward' }));
		expect(await range('Month')).toBeChecked();
	});

	test('custom dates are not remembered', async () => {
		mockApi([disk()]);
		const dated = renderAt();
		await userEvent.click(await screen.findByRole('button', { name: 'Dates' }));
		fireEvent.change(screen.getByLabelText('From'), { target: { value: '2025-06-04' } });
		await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
		expect(screen.getByTestId('location')).toHaveTextContent('from=2025-06-04');
		dated.unmount();

		renderAt();
		expect(await range('Last 24 h')).toBeChecked();
	});

	test.each(['not json', '"fortnight"', '7'])('ignores an unusable stored range: %s', async stored => {
		localStorage.setItem('spinwatch:range:power', stored);
		mockApi([disk()]);
		renderAt();
		expect(await range('Last 24 h')).toBeChecked();
	});
});

describe('the fleet strip', () => {
	test('opts both power requests into typical wattage and keeps the choice when selecting a drive', async () => {
		const user = userEvent.setup();
		mockApi([disk(), disk({ id: 2, label: 'tank-2' })]);
		renderAt();
		const toggle = await screen.findByRole('switch', { name: 'Estimate mode' });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		await user.click(toggle);
		expect(toggle).toHaveAttribute('aria-checked', 'true');
		expect(await screen.findByText(/Missing wattage filled with typical-drive figures/)).toBeInTheDocument();
		await waitFor(() => {
			expect(api.getFleetPower).toHaveBeenLastCalledWith(expect.objectContaining({ estimate: '1' }), expect.anything());
			expect(api.getDrivePower).toHaveBeenLastCalledWith(
				1,
				expect.objectContaining({ estimate: '1' }),
				expect.anything(),
			);
		});
		await user.click(screen.getByRole('button', { name: /tank-2/ }));
		await waitFor(() => {
			expect(api.getDrivePower).toHaveBeenLastCalledWith(
				2,
				expect.objectContaining({ estimate: '1' }),
				expect.anything(),
			);
		});
		await user.click(toggle);
		await waitFor(() => {
			expect(api.getFleetPower).toHaveBeenLastCalledWith(
				expect.not.objectContaining({ estimate: '1' }),
				expect.anything(),
			);
			expect(api.getDrivePower).toHaveBeenLastCalledWith(
				2,
				expect.not.objectContaining({ estimate: '1' }),
				expect.anything(),
			);
		});
	});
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
	test('a drive no longer reported retains its history without stale readings or watts', async () => {
		mockApi([disk({ id: 1, current_tier: 'spinning', present: false })]);
		renderAt();
		const detail = within(await screen.findByRole('region', { name: 'Selected drive' }));
		expect(await detail.findByText('36 Wh')).toBeInTheDocument();
		expect(detail.getByText(/not reported/)).toBeInTheDocument();
		expect(detail.getByText('Draw now').parentElement).toHaveTextContent('—');
		expect(document.querySelector('.sw-dd__levels .is-current')).toBeNull();
		expect(fleetStrip().getByText(/not reported/)).toBeInTheDocument();
		expect(fleetStrip().queryByText(/spinning/)).not.toBeInTheDocument();
		expect(fleetStrip().getByTitle('estimated draw now')).toHaveTextContent('—');
	});

	test('the summary counts drives and watts only for reported disks', async () => {
		mockApi([disk({ id: 1 }), disk({ id: 2, label: 'tank-2', current_tier: 'spinning', present: false })]);
		renderAt();
		const group = await screen.findByRole('group', { name: 'All drives summary' });
		expect(group).toHaveTextContent(/0 \/ 1\s*drives/);
		expect(group).not.toHaveTextContent(/missing/);
		await waitFor(() => expect(summary().getByText('Draw now').closest('.sw-statpill')).toHaveTextContent(/1\.0\s*W/));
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
					.getByText(/Standby saved/)
					.closest('.sw-statpill'),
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

	test('a late answer for the previous drive does not set First seen', async () => {
		mockApi([disk({ id: 1, label: 'a' }), disk({ id: 2, label: 'b' })]);
		let answerA: (d: Disk) => void = () => {};
		vi.spyOn(api, 'getDisk').mockImplementation(id =>
			id === 1
				? new Promise<Disk>(resolve => {
						answerA = resolve;
					})
				: Promise.resolve({ ...disk({ id: 2, label: 'b' }), created_at: null } as Disk),
		);
		renderAt();
		await screen.findByRole('heading', { name: 'a' });
		await userEvent.click(fleetStrip().getByRole('button', { name: /^b/ }));
		await screen.findByRole('heading', { name: 'b' });
		await act(async () => answerA({ ...disk({ id: 1, label: 'a' }), created_at: NOW - 86_400 } as Disk));
		const firstSeen = screen.getByText('First seen').nextElementSibling;
		expect(firstSeen).toHaveTextContent('—');
	});

	test('the drive shows its vdev role and identity without ZFS health', async () => {
		mockApi([disk({ vdev_class: 'data', vdev_group: 'raidz2-0', vdev_state: 'FAULTED' })]);
		renderAt();
		const head = (await screen.findByRole('heading', { name: 'tank-1' })).closest('.sw-dd__head')!;
		expect(head).toHaveTextContent('pool tank · raidz2-0');
		expect(screen.getByText('Identity')).toBeInTheDocument();
		expect(screen.getByText('Serial')).toBeInTheDocument();
		expect(screen.queryByText(/FAULTED|vdev state|CKSUM/)).toBeNull();
	});

	test('the URL names the drive', async () => {
		mockApi([disk({ id: 1, label: 'a' }), disk({ id: 2, label: 'b' })]);
		renderAt('/drives/2?range=month&estimate=1');
		expect(await screen.findByRole('heading', { name: 'b' })).toBeInTheDocument();
		expect(screen.getByTestId('location')).toHaveTextContent('/power/drives/2?range=30d&estimate=1');
	});

	test('the range switch refetches with daily bins', async () => {
		const { power } = mockApi([disk()]);
		let finishMonth!: (data: FleetPower) => void;
		const month = new Promise<FleetPower>(resolve => {
			finishMonth = resolve;
		});
		vi.mocked(api.getFleetPower)
			.mockResolvedValueOnce(fleet([1]))
			.mockReturnValue(month);
		renderAt();
		expect(await screen.findByRole('heading', { name: 'All drives · last 24 h' })).toBeInTheDocument();
		await userEvent.click(screen.getByRole('radio', { name: 'Month' }));
		expect(screen.queryByRole('region', { name: 'Drive power' })).not.toBeInTheDocument();
		await waitFor(() =>
			expect(power).toHaveBeenLastCalledWith(1, expect.objectContaining({ bin: 'day' }), expect.anything()),
		);
		expect(screen.getByRole('radio', { name: 'Month' })).toHaveAttribute('aria-checked', 'true');
		finishMonth(fleet([1]));
		expect(await screen.findByRole('heading', { name: 'All drives · last 30 days' })).toBeInTheDocument();
	});

	test.each(['30d', '365d'])('opens a date from the %s timeline and restores history', async preset => {
		const { power } = mockApi([disk({ id: 7 })]);
		const from = new Date(2025, 5, 4).getTime() / 1000;
		const to = new Date(2025, 5, 5).getTime() / 1000;
		power.mockResolvedValue(drivePower(7, { from, to, bins: [bin(from, to)] }));
		const overview = `/power/drives/7?range=${preset}&estimate=1`;
		const day = '/power/drives/7?estimate=1&from=2025-06-04&to=2025-06-05';
		renderAt(overview);

		const column = await screen.findByRole('link', { name: 'View Jun 04' });
		expect(column).toHaveAttribute('href', day);
		await userEvent.click(column);
		expect(await screen.findByText(/Timeline · .*2025 · 1-min bins/)).toBeInTheDocument();
		expect(screen.getByTestId('location')).toHaveTextContent(day);
		expect(power).toHaveBeenLastCalledWith(
			7,
			{ from: String(from), to: String(to), bin: '60', estimate: '1' },
			expect.anything(),
		);
		expect(api.getFleetPower).toHaveBeenLastCalledWith(
			{ from: String(from), to: String(to), estimate: '1' },
			expect.anything(),
		);
		expect(api.getEvents).toHaveBeenLastCalledWith({ disk_id: 7, from, to: to - 1, limit: 500 }, expect.anything());
		await waitFor(() =>
			expect(api.getActivity).toHaveBeenLastCalledWith({ pool: 'tank', from, to }, expect.anything()),
		);
		expect(api.getDriveIo).toHaveBeenLastCalledWith(
			7,
			{ from: String(from), to: String(to), bin: '3600' },
			expect.anything(),
		);

		await userEvent.click(screen.getByRole('button', { name: 'Back' }));
		expect(await screen.findByRole('link', { name: 'View Jun 04' })).toBeInTheDocument();
		expect(screen.getByTestId('location')).toHaveTextContent(overview);
		await userEvent.click(screen.getByRole('button', { name: 'Forward' }));
		expect(await screen.findByText(/Timeline · .*2025 · 1-min bins/)).toBeInTheDocument();
		expect(screen.getByTestId('location')).toHaveTextContent(day);
	});

	test('a dated bookmark for an unavailable drive does not fetch another drive', async () => {
		const { power } = mockApi([disk({ id: 2, label: 'other-drive' })]);
		const dates = '?from=2025-06-04&to=2025-06-05';
		renderAt('/power/drives/7' + dates);

		expect(await screen.findByText(/The drive in this link is unavailable/)).toBeInTheDocument();
		expect(power).not.toHaveBeenCalled();
		expect(api.getDriveIo).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole('button', { name: /^other-drive/ }));
		await waitFor(() => expect(power).toHaveBeenCalledWith(2, expect.anything(), expect.anything()));
		expect(screen.getByTestId('location')).toHaveTextContent('/power/drives/2' + dates);
	});

	test('uses only activity during each pool membership in a dated window', async () => {
		const from = new Date(2025, 5, 4).getTime() / 1000;
		const to = new Date(2025, 5, 5).getTime() / 1000;
		const movedAt = from + 3600;
		const { power } = mockApi([disk({ id: 7, pool: 'new-pool' })]);
		power.mockResolvedValue(drivePower(7, { from, to, bins: [bin(from, to)] }));
		vi.mocked(api.getMemberships).mockResolvedValue([
			{ id: 1, disk_id: 7, pool: 'old-pool', device: '/dev/sda', joined_at: from - 100, left_at: movedAt },
			{ id: 2, disk_id: 7, pool: 'new-pool', device: '/dev/sda', joined_at: movedAt, left_at: null },
			{ id: 3, disk_id: 8, pool: 'unrelated-pool', device: '/dev/sdb', joined_at: from, left_at: null },
		]);
		const span = (kind: string, started_at: number, ended_at: number): ActivityItemDTO => ({
			id: started_at,
			type: 'maintenance',
			pool: 'old-pool',
			kind,
			started_at,
			ended_at,
			woke_disk: 0,
		});
		vi.mocked(api.getActivity).mockImplementation(async params =>
			params?.pool === 'old-pool'
				? [span('scrub', movedAt - 100, movedAt + 100), span('after move', movedAt, movedAt + 100)]
				: [span('trim', movedAt - 100, movedAt + 100), span('next day', to, to + 100)],
		);
		renderAt('/power/drives/7?from=2025-06-04&to=2025-06-05');

		expect(await screen.findByText('ZFS scrub')).toBeInTheDocument();
		expect(screen.getByText('ZFS trim')).toBeInTheDocument();
		expect(screen.queryByText('ZFS after move')).not.toBeInTheDocument();
		expect(screen.queryByText('ZFS next day')).not.toBeInTheDocument();
		expect(api.getActivity).toHaveBeenCalledTimes(2);
		expect(api.getActivity).toHaveBeenCalledWith({ pool: 'old-pool', from, to: movedAt }, expect.anything());
		expect(api.getActivity).toHaveBeenCalledWith({ pool: 'new-pool', from: movedAt, to }, expect.anything());
		const scrub = document.querySelector<HTMLElement>('[title^="ZFS scrub"]');
		const trim = document.querySelector<HTMLElement>('[title^="ZFS trim"]');
		expect(parseFloat(scrub?.style.width ?? '')).toBeCloseTo((100 / (to - from)) * 100);
		expect(parseFloat(trim?.style.left ?? '')).toBeCloseTo((3600 / (to - from)) * 100);
	});

	test('an inclusive date picker writes an exclusive end and uses daily bins for a longer range', async () => {
		const { power } = mockApi([disk()]);
		renderAt('/power/drives/1?range=30d');
		await userEvent.click(await screen.findByRole('button', { name: 'Dates' }));
		fireEvent.change(screen.getByLabelText('From'), { target: { value: '2025-06-04' } });
		fireEvent.change(screen.getByLabelText('Through'), { target: { value: '2025-06-10' } });
		await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
		expect(screen.getByTestId('location')).toHaveTextContent('/power/drives/1?from=2025-06-04&to=2025-06-11');
		await waitFor(() =>
			expect(power).toHaveBeenLastCalledWith(
				1,
				expect.objectContaining({
					from: String(new Date(2025, 5, 4).getTime() / 1000),
					to: String(new Date(2025, 5, 11).getTime() / 1000),
					bin: 'day',
				}),
				expect.anything(),
			),
		);
	});

	test('rejects impossible calendar dates in a deep link', async () => {
		const { power } = mockApi([disk()]);
		renderAt('/power/drives/1?from=2025-02-30&to=2025-03-04');
		expect(await screen.findByRole('alert')).toHaveTextContent('Choose a valid date range');
		expect(power).not.toHaveBeenCalled();
		expect(api.getFleetPower).not.toHaveBeenCalled();
	});

	test('marks historical standby estimates without styling model-specific draw', async () => {
		const fleetResult = fleet([1]);
		const tileData = fleetResult.drives[0]!;
		tileData.totals.typical = { saved: true, no_standby: true };
		tileData.day = [bin(NOW - 3600, NOW)];
		const { power } = mockApi([disk()], fleetResult);
		const detail = drivePower(1);
		detail.totals.typical = { saved: true, no_standby: true };
		detail.bins[0]!.typical = { saved: true, no_standby: true };
		power.mockResolvedValue(detail);

		renderAt('/drives?range=year&estimate=1');
		const tile = await screen.findByRole('button', { name: /^tank-1/ });
		expect(within(tile).getByText('5.0 Wh saved')).toHaveClass('sw-dd__est-num');
		expect(within(tile).getByText('1.0 W')).not.toHaveClass('sw-dd__est-num');
		expect(tile.querySelector('.sw-dd__mini')).not.toHaveClass('is-estimated');

		const bars = await screen.findByRole('img', { name: 'No-standby estimate 96 Wh, actual 60 Wh' });
		expect(within(bars).getByText('96 Wh')).toHaveClass('sw-dd__est-num');
		expect(within(bars).getByText('60 Wh')).not.toHaveClass('sw-dd__est-num');
		const timeline = screen.getByRole('img', { name: /Estimated power draw/ });
		expect(timeline.querySelector('.sw-dd__estimate')).toHaveClass('is-estimated');
		expect(timeline.querySelector('.sw-dd__trace')).not.toHaveClass('is-estimated');
	});

	test('a corrected shared write refreshes the selected day and links to the first writer', async () => {
		const from = new Date(2025, 5, 4).getTime() / 1000;
		const to = new Date(2025, 5, 5).getTime() / 1000;
		const { power } = mockApi([disk()]);
		power.mockResolvedValue(drivePower(1, { from, to, bins: [bin(from, to)] }));
		renderAt('/power/drives/1?from=2025-06-04&to=2025-06-05');
		expect(await screen.findByText('No wakes in this range.')).toBeInTheDocument();
		await waitFor(() => expect(api.getActivity).toHaveBeenCalled());
		for (const fetch of [api.getEvents, api.getActivity, api.getDriveIo]) vi.mocked(fetch).mockClear();

		const wake: WakeEvent = {
			id: 1,
			pool: 'tank',
			woken_at: from + 100,
			disks: [{ disk_id: 1, device: '/dev/sda', label: 'tank-1' }],
			waker_pid: 5,
			waker_process: 'smbd',
			container_id: null,
			container_name: null,
			container_image: null,
			compose_project: null,
			compose_service: null,
			attribution_source: 'txg_writer',
			attribution_confidence: 'high',
			identity_id: 3,
			waker_ties: [{ process_name: 'restic', identity_id: 4, source: 'txg_writer' }],
		};
		vi.mocked(api.getEvents).mockResolvedValue([wake]);
		act(() => useStore.getState().setLatestWakeEvent({ ...wake, attribution_updated: true }));
		expect(await screen.findByRole('link', { name: /smbd · write \(with restic\)/ })).toHaveAttribute(
			'href',
			'/processes/3',
		);
		expect(api.getEvents).toHaveBeenCalledWith({ disk_id: 1, from, to: to - 1, limit: 500 }, expect.anything());
		expect(api.getDriveIo).toHaveBeenCalledWith(
			1,
			{ from: String(from), to: String(to), bin: '3600' },
			expect.anything(),
		);
		await waitFor(() => expect(api.getActivity).toHaveBeenCalledWith({ pool: 'tank', from, to }, expect.anything()));

		// A second correction of the same wake reads everything again.
		vi.mocked(api.getEvents).mockResolvedValue([{ ...wake, waker_process: 'late-writer', waker_ties: [] }]);
		act(() => useStore.getState().setLatestWakeEvent({ ...wake, attribution_updated: true }));
		expect(await screen.findByRole('link', { name: /late-writer · write/ })).toBeInTheDocument();
		await waitFor(() => expect(api.getDriveIo).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(api.getActivity).toHaveBeenCalledTimes(2));
	});

	test('the timeline shows standby share, wakes and only the power levels used', async () => {
		mockApi([disk()]);
		renderAt();
		await screen.findByText(/· 1-min bins/);
		const drive = screen.getByRole('region', { name: 'Selected drive' });
		expect(within(drive).getByText('50%')).toBeInTheDocument();
		expect(within(drive).getByText('2 in range')).toBeInTheDocument();
		expect(document.querySelector('.sw-dd__levels .is-current')).toHaveTextContent('STANDBY_Z');
		expect(document.querySelector('.sw-dd__levels')).not.toHaveTextContent('ACTIVE');
	});
});

describe('live updates (#528)', () => {
	test('a state change over SSE shows without a reload', async () => {
		mockApi([disk({ id: 1, current_tier: 'sleep' })]);
		useStore.getState().setDrives([disk({ id: 1, current_tier: 'sleep' })]);
		renderAt();
		await waitFor(() => expect(fleetStrip().getByText(/standby/)).toBeInTheDocument());
		act(() => useStore.getState().updateDrive({ id: 1, current_tier: 'spinning', last_state_change: NOW }));
		expect(await fleetStrip().findByText(/spinning/)).toBeInTheDocument();
	});

	test('a drive pulled since the app loaded reads as not reported', async () => {
		useStore.getState().setDrives([disk({ id: 1, present: true, current_tier: 'spinning' })]);
		mockApi([disk({ id: 1, present: false, current_tier: 'spinning' })]);
		renderAt();
		await screen.findByRole('region', { name: 'All drives' });
		expect(await fleetStrip().findByText(/not reported/)).toBeInTheDocument();
	});
});

describe('below the timeline', () => {
	test('the power section leads with saved energy and its share of the estimate', async () => {
		mockApi([disk()]);
		renderAt();
		expect(await screen.findByText('36 Wh')).toBeInTheDocument();
		expect(screen.getByText('38%')).toBeInTheDocument();
		expect(screen.getByRole('img', { name: /No-standby estimate 96 Wh, actual 60 Wh/ })).toBeInTheDocument();
	});

	test('a busy row priced at idle carries a (?) that opens the reason', async () => {
		const { power } = mockApi([disk()]);
		power.mockImplementation(async id =>
			drivePower(id, {
				states: [
					{
						reading: 'ACTIVE',
						priced_as: 'ACTIVE',
						tier: 'spinning',
						split: false,
						assumed: true,
						seconds: 60,
						watts: 4,
						wh: 0.07,
					},
				],
			}),
		);
		renderAt();
		fireEvent.click(await screen.findByRole('button', { name: 'Why this is a lower bound' }));
		expect(screen.getByRole('dialog')).toHaveTextContent(/busy time is priced at the idle wattage/);
	});

	test('the drive’s alerts are listed', async () => {
		const d = disk();
		mockApi([d]);
		useStore.getState().setAlerts([
			{
				id: 9,
				key: 'k',
				rule: 'r',
				severity: 'warn',
				title: 'An alert about this drive',
				detail: null,
				context: null,
				disk_id: 1,
				raised_at: NOW,
				updated_at: NOW,
				acked_at: null,
				cleared_at: null,
			},
		]);
		renderAt();
		expect(await screen.findByText('An alert about this drive')).toBeInTheDocument();
	});

	test('the model name links to its entry on the Drives page', async () => {
		mockApi([disk()]);
		renderAt();
		expect(await screen.findByRole('link', { name: 'MODEL-A' })).toHaveAttribute('href', '/models#model-model-a');
	});
});

test('pool activity follows the range and labels activity estimates and wake counts', async () => {
	mockApi([disk()]);
	const io = vi.mocked(api.getDriveIo);
	renderAt('/power?range=all');
	expect(await screen.findByRole('link', { name: 'rsync' })).toHaveAttribute('href', '/processes/3');
	expect(screen.getByText('4 more processes:', { exact: false })).toBeInTheDocument();
	expect(screen.getByRole('columnheader', { name: 'Est. activity' })).toBeInTheDocument();
	expect(screen.getByRole('columnheader', { name: 'Wakes' })).toBeInTheDocument();
	fireEvent.click(screen.getByRole('button', { name: 'Wake evidence for rsync, 1 wake' }));
	expect(screen.getByRole('dialog', { name: 'Wake evidence' })).toHaveTextContent('1 read wake');
	expect(io).toHaveBeenLastCalledWith(1, expect.objectContaining({ from: 'all', bin: 'week' }), expect.anything());
});

test('IO attribution keeps its rows while a refresh is in flight', async () => {
	mockApi([disk()]);
	const at = (nowSec: number) => (
		<MemoryRouter>
			<IoAttribution diskId={1} range="day" nowSec={nowSec} />
		</MemoryRouter>
	);
	const { rerender } = render(at(NOW));
	await screen.findByRole('link', { name: 'rsync' });
	vi.mocked(api.getDriveIo).mockReturnValue(new Promise(() => {}));
	rerender(at(NOW + 60));
	expect(screen.getByRole('link', { name: 'rsync' })).toBeInTheDocument();
	expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
});

test('a used state with no datasheet figure is labelled ? W, with the reason behind the ?', async () => {
	const { power } = mockApi([disk()]);
	power.mockImplementation(async id =>
		drivePower(id, {
			levels: [
				{ state: 'IDLE', watts: 7.3, used: true },
				{ state: 'STANDBY', watts: null, used: true, guess: 1.1 },
			],
			now: { reading: 'STANDBY', since: NOW - 3600, watts: null, lower_bound: false },
		}),
	);
	renderAt();
	const label = await screen.findByText('STANDBY', { selector: '.sw-dd__levels .sw-dd__lvname' });
	expect(label.parentElement).toHaveTextContent('? W STANDBY');
	fireEvent.click(screen.getByRole('button', { name: 'Why STANDBY has no wattage' }));
	expect(screen.getByRole('dialog')).toHaveTextContent(
		/No datasheet figure for STANDBY on this drive. Drawn at about 1.1 W/,
	);
});

test('the header follows the live state, not an older power fetch', async () => {
	const { power } = mockApi([
		disk({ current_raw_state: 'STANDBY_Z', current_tier: 'sleep', last_state_change: NOW - 600 }),
	]);
	power.mockImplementation(async id =>
		drivePower(id, { now: { reading: 'ACTIVE', since: NOW - 3 * 3600, watts: 5, lower_bound: false } }),
	);
	renderAt();
	await screen.findByText(/· 1-min bins/);
	const head = screen.getByRole('heading', { name: 'tank-1' }).parentElement!;
	expect(head).toHaveTextContent('STANDBY_Z · for 10m');
	expect(head).not.toHaveTextContent('ACTIVE');
});

test('shows a failed drive list with retry before showing an empty fleet', async () => {
	mockApi([]);
	vi.mocked(api.getDisks).mockRejectedValueOnce(new Error('offline'));
	renderAt();
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load drives');
	expect(screen.queryByText('No monitored drives yet.')).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByText('No monitored drives yet.')).toBeInTheDocument();
});

describe('request failures on the drive detail', () => {
	afterEach(() => useStore.setState({ drivesError: null }));

	test('a drive with no pool shows the empty pool activity state instead of loading forever', async () => {
		mockApi([disk({ pool: null })]);
		renderAt('/power/drives/1');
		expect(await screen.findByText('no pool activity recorded')).toBeInTheDocument();
		expect(screen.queryByText('loading…')).toBeNull();
	});

	test('a failed pool activity read is not shown as still loading', async () => {
		mockApi([disk()]);
		vi.mocked(api.getActivity).mockRejectedValue(new Error('offline'));
		renderAt('/power/drives/1');
		expect(await screen.findByText('Could not load pool activity.')).toBeInTheDocument();
		expect(screen.queryByText('loading…')).toBeNull();
	});

	test('the live-state notice clears once a drive read succeeds', async () => {
		mockApi([disk()]);
		vi.spyOn(api, 'getPools').mockResolvedValue([]);
		vi.mocked(api.getDisks).mockRejectedValueOnce(new Error('offline'));
		await useStore.getState().loadDrives();
		expect(useStore.getState().drivesError).not.toBeNull();
		renderAt('/power/drives/1');
		await screen.findByRole('region', { name: 'Selected drive' });
		await waitFor(() => expect(screen.queryByText(/Could not refresh live drive states/)).toBeNull());
	});
});
