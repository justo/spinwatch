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
	latestWakeEvent: WakeEvent | null;
	setDrives: (disks: Disk[]) => void;
	updateDrive: (patch: Partial<Disk> & { id: number }) => void;
	loadDrives: () => Promise<void>;
	setLatestWakeEvent: (e: WakeEvent) => void;
};

export const createDrivesSlice: StateCreator<DrivesSlice, [], [], DrivesSlice> = (set, get) => ({
	drives: {},
	poolStatus: {},
	lastUpdated: null,
	latestWakeEvent: null,

	setDrives: disks => {
		const map: Record<number, Disk> = {};
		for (const disk of disks) {
			map[disk.id] = disk;
		}
		set({ drives: map, lastUpdated: new Date() });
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

	loadDrives: async () => {
		// Pool status is best-effort and must never cost the page its drives: a
		// probe predating #209 leaves the snapshot empty, which reads as "no
		// opinion" downstream and renders exactly as it did before.
		const [disks, pools] = await Promise.all([api.getDisks(), api.getPools().catch(() => [] as PoolStatus[])]);
		get().setDrives(disks);
		set({ poolStatus: Object.fromEntries(pools.map(p => [p.name, p])) });
	},

	setLatestWakeEvent: e => set({ latestWakeEvent: e }),
});
