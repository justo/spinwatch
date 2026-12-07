import type { StateCreator } from 'zustand';
import { type Disk, type PoolStatus, type WakeEvent, api } from '../api';

export type DrivesSlice = {
	drives: Record<number, Disk>;
	/**
	 * Pool-level ZFS state by pool name (#209). Loaded beside the drives because
	 * it is the same snapshot from the same tick, and a pool card needs both to
	 * render one coherent answer. Keyed rather than a list so a panel can look up
	 * its own pool without scanning.
	 */
	poolStatus: Record<string, PoolStatus>;
	lastUpdated: Date | null;
	drivesPending: boolean;
	drivesError: string | null;
	poolStatusError: boolean;
	latestWakeEvent: WakeEvent | null;
	setDrives: (disks: Disk[]) => void;
	updateDrive: (patch: Partial<Disk> & { id: number }) => void;
	loadDrives: () => Promise<void>;
	setLatestWakeEvent: (e: WakeEvent) => void;
};

export const createDrivesSlice: StateCreator<DrivesSlice, [], [], DrivesSlice> = (set, get) => {
	let inFlight: Promise<void> | undefined;
	// Pool status is best-effort and must never cost the page its drives (#209).
	const load = async () => {
		set({ drivesPending: true });
		const [disks, pools] = await Promise.allSettled([
			Promise.resolve().then(() => api.getDisks()),
			Promise.resolve().then(() => api.getPools()),
		]);
		const diskList = disks.status === 'fulfilled' && Array.isArray(disks.value) ? disks.value : null;
		const poolList = pools.status === 'fulfilled' && Array.isArray(pools.value) ? pools.value : null;
		if (diskList) get().setDrives(diskList);
		set({
			drivesPending: false,
			drivesError: diskList ? null : 'Could not load drives.',
			poolStatusError: poolList === null,
			...(poolList && { poolStatus: Object.fromEntries(poolList.map(p => [p.name, p])) }),
		});
	};
	return {
		drives: {},
		poolStatus: {},
		lastUpdated: null,
		drivesPending: false,
		drivesError: null,
		poolStatusError: false,
		latestWakeEvent: null,

		setDrives: disks => {
			const map: Record<number, Disk> = {};
			for (const disk of disks) {
				map[disk.id] = disk;
			}
			set({ drives: map, lastUpdated: new Date(), drivesError: null });
		},

		updateDrive: patch => {
			set(state => {
				const existing = state.drives[patch.id];
				if (existing === undefined) return state;
				return {
					drives: { ...state.drives, [patch.id]: { ...existing, ...patch } },
					lastUpdated: new Date(),
				};
			});
		},

		loadDrives: () => {
			inFlight ??= load().finally(() => {
				inFlight = undefined;
			});
			return inFlight;
		},

		setLatestWakeEvent: e => set({ latestWakeEvent: e }),
	};
};
