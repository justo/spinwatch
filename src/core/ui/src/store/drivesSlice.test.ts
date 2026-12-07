import { describe, test, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import { createDrivesSlice, type DrivesSlice } from './drivesSlice';
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice';
import { createTimelineSlice, type TimelineSlice } from './timelineSlice';
import { api } from '../api';
import type { Disk } from '../api';
import { GENERIC_PROFILE } from '../test/profileFixture';

vi.mock('../api', () => ({ api: { getDisks: vi.fn(), getPools: vi.fn() } }));

type TestState = DrivesSlice & ConnectionSlice & TimelineSlice;

function makeStore() {
	return create<TestState>()((...a) => ({
		...createDrivesSlice(...a),
		...createConnectionSlice(...a),
		...createTimelineSlice(...a),
	}));
}

const minimalDisk = (overrides: Partial<Disk> & { id: number }): Disk => ({
	device: '/dev/sda',
	label: null,
	pool: null,
	model: null,
	serial: null,
	last_seen_at: null,
	present: true,
	spec_id: null,
	current_raw_state: null,
	current_tier: null,
	last_state_change: null,
	wake_count_24h: 0,
	wake_count_7d: 0,
	profile: GENERIC_PROFILE,
	...overrides,
});

describe('drivesSlice', () => {
	let store: ReturnType<typeof makeStore>;

	beforeEach(() => {
		store = makeStore();
	});

	test('setDrives([disk1, disk2]) — drives keyed by id, lastUpdated is a Date', () => {
		const disk1 = minimalDisk({ id: 1, device: '/dev/sda' });
		const disk2 = minimalDisk({ id: 2, device: '/dev/sdb' });

		store.getState().setDrives([disk1, disk2]);

		const { drives, lastUpdated } = store.getState();
		expect(drives[1]).toEqual(disk1);
		expect(drives[2]).toEqual(disk2);
		expect(Object.keys(drives)).toHaveLength(2);
		expect(lastUpdated).toBeInstanceOf(Date);
	});

	test('setDrives([]) — drives becomes {}, lastUpdated still set', () => {
		const disk1 = minimalDisk({ id: 1 });
		store.getState().setDrives([disk1]);
		store.getState().setDrives([]);

		const { drives, lastUpdated } = store.getState();
		expect(drives).toEqual({});
		expect(lastUpdated).toBeInstanceOf(Date);
	});

	test('updateDrive — label updated, other fields unchanged, lastUpdated set', () => {
		const disk = minimalDisk({ id: 10, device: '/dev/sdc', pool: 'tank' });
		store.getState().setDrives([disk]);

		store.getState().updateDrive({ id: 10, label: 'renamed' });

		const { drives, lastUpdated } = store.getState();
		expect(drives[10].label).toBe('renamed');
		expect(drives[10].device).toBe('/dev/sdc');
		expect(drives[10].pool).toBe('tank');
		expect(lastUpdated).toBeInstanceOf(Date);
	});

	test('updateDrive with unknown id — no crash, drives map unchanged', () => {
		const disk = minimalDisk({ id: 5 });
		store.getState().setDrives([disk]);
		const drivesBefore = store.getState().drives;

		expect(() => store.getState().updateDrive({ id: 999 })).not.toThrow();

		expect(store.getState().drives).toEqual(drivesBefore);
	});

	test('loadDrives() — mocked api.getDisks populates drives', async () => {
		const testDisk = minimalDisk({ id: 42, device: '/dev/sdd' });
		vi.mocked(api.getDisks).mockResolvedValueOnce([testDisk]);
		vi.mocked(api.getPools).mockResolvedValueOnce([]);

		await store.getState().loadDrives();

		const { drives } = store.getState();
		expect(drives[42]).toEqual(testDisk);
	});

	// Pool state (#209) arrives on the same load, keyed by name so a panel can
	// find its own without scanning.
	test('loadDrives() keys pool status by pool name', async () => {
		vi.mocked(api.getDisks).mockResolvedValueOnce([]);
		vi.mocked(api.getPools).mockResolvedValueOnce([
			{ name: 'tank', health: 'DEGRADED', status_text: 'faulted', errors_text: '' },
		]);

		await store.getState().loadDrives();

		expect(store.getState().poolStatus.tank?.health).toBe('DEGRADED');
	});

	// A probe predating #209 has no /pools to answer with. Losing pool state must
	// never cost the page its drives — the whole app is the drive list.
	test('loadDrives() still populates drives when pool status fails', async () => {
		const testDisk = minimalDisk({ id: 7, device: '/dev/sde' });
		vi.mocked(api.getDisks).mockResolvedValueOnce([testDisk]);
		vi.mocked(api.getPools).mockRejectedValueOnce(new Error('404'));

		await store.getState().loadDrives();

		expect(store.getState().drives[7]).toEqual(testDisk);
		expect(store.getState().poolStatus).toEqual({});
	});

	test('a failed refresh keeps the last drives, and a later success clears the error', async () => {
		const disk = minimalDisk({ id: 1 });
		vi.mocked(api.getDisks).mockResolvedValueOnce([disk]);
		vi.mocked(api.getPools).mockResolvedValue([{ name: 'tank', health: 'ONLINE', status_text: '', errors_text: '' }]);
		await store.getState().loadDrives();
		const loadedAt = store.getState().lastUpdated;

		vi.mocked(api.getDisks).mockRejectedValueOnce(new Error('500'));
		vi.mocked(api.getPools).mockRejectedValueOnce(new Error('500'));
		await expect(store.getState().loadDrives()).resolves.toBeUndefined();
		expect(store.getState().drives[1]).toEqual(disk);
		expect(store.getState().lastUpdated).toBe(loadedAt);
		expect(store.getState().drivesError).toBeTruthy();
		expect(store.getState().poolStatusError).toBe(true);
		expect(store.getState().poolStatus.tank?.health).toBe('ONLINE');
		expect(store.getState().drivesPending).toBe(false);

		vi.mocked(api.getDisks).mockResolvedValueOnce([disk]);
		await store.getState().loadDrives();
		expect(store.getState().drivesError).toBeNull();
		expect(store.getState().poolStatusError).toBe(false);
	});

	test('a drive list that is not an array is an error, not an empty fleet', async () => {
		vi.mocked(api.getDisks).mockResolvedValueOnce({ error: 'proxy' } as never);
		vi.mocked(api.getPools).mockResolvedValueOnce([]);
		await store.getState().loadDrives();
		expect(store.getState().drivesError).toBeTruthy();
		expect(store.getState().lastUpdated).toBeNull();
	});

	test('a synchronous throw from the client still settles the load', async () => {
		vi.mocked(api.getDisks).mockImplementationOnce(() => {
			throw new Error('sync');
		});
		vi.mocked(api.getPools).mockResolvedValueOnce([]);
		await expect(store.getState().loadDrives()).resolves.toBeUndefined();
		expect(store.getState().drivesError).toBeTruthy();
		expect(store.getState().drivesPending).toBe(false);
	});

	test('overlapping loads share one request, and the next load fetches again', async () => {
		let release!: (d: Disk[]) => void;
		vi.mocked(api.getDisks).mockClear();
		vi.mocked(api.getDisks).mockReturnValueOnce(new Promise<Disk[]>(r => (release = r)));
		vi.mocked(api.getPools).mockResolvedValue([]);
		const a = store.getState().loadDrives();
		const b = store.getState().loadDrives();
		expect(store.getState().drivesPending).toBe(true);
		release([minimalDisk({ id: 2 })]);
		await Promise.all([a, b]);
		expect(api.getDisks).toHaveBeenCalledTimes(1);
		vi.mocked(api.getDisks).mockResolvedValueOnce([]);
		await store.getState().loadDrives();
		expect(api.getDisks).toHaveBeenCalledTimes(2);
	});
});
