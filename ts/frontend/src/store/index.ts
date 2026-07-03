import { create } from 'zustand';
import { createDrivesSlice, type DrivesSlice } from './drivesSlice';
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice';
import { createTimelineSlice, type TimelineSlice, type ViewState } from './timelineSlice';
import type { Disk } from '../api';

export type RootState = DrivesSlice & ConnectionSlice & TimelineSlice;

export const useStore = create<RootState>()((...a) => ({
	...createDrivesSlice(...a),
	...createConnectionSlice(...a),
	...createTimelineSlice(...a),
}));

// ---------------------------------------------------------------------------
// Drives selectors
// ---------------------------------------------------------------------------

export const selectDrives = (s: RootState): Disk[] => Object.values(s.drives);

export const selectDriveById =
	(id: number) =>
	(s: RootState): Disk | undefined =>
		s.drives[id];

export const selectLastUpdated = (s: RootState): Date | null => s.lastUpdated;

export const selectDrivesByPool = (s: RootState): Map<string, Disk[]> => {
	const map = new Map<string, Disk[]>();
	for (const disk of Object.values(s.drives)) {
		const key = disk.pool ?? 'Unknown';
		const bucket = map.get(key);
		if (bucket !== undefined) {
			bucket.push(disk);
		} else {
			map.set(key, [disk]);
		}
	}
	return map;
};

// ---------------------------------------------------------------------------
// Connection selectors
// ---------------------------------------------------------------------------

export const selectConnectionStatus = (s: RootState) => s.connectionStatus;

export const selectConnectionError = (s: RootState) => s.connectionError;

// ---------------------------------------------------------------------------
// Timeline selectors
// ---------------------------------------------------------------------------

export const selectTracks = (s: RootState) => s.tracks;

export const selectView =
	(group: string) =>
	(s: RootState): ViewState | undefined =>
		s.views[group];

export const selectHistory = (serial: string) => (s: RootState) => s.history[serial];

export const selectActivity = (pool: string) => (s: RootState) => s.activityByPool[pool] ?? [];
