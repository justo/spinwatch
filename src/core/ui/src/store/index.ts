import { create } from 'zustand';
import { createDrivesSlice, type DrivesSlice } from './drivesSlice';
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice';
import { createTimelineSlice, type TimelineSlice, type ViewState } from './timelineSlice';
import { createAlertsSlice, type AlertsSlice } from './alertsSlice';
import { createIdentitySlice, type IdentitySlice } from './identitySlice';
import type { Disk, Alert } from '../api';

export type RootState = DrivesSlice & ConnectionSlice & TimelineSlice & AlertsSlice & IdentitySlice;

export const useStore = create<RootState>()((...a) => ({
	...createDrivesSlice(...a),
	...createConnectionSlice(...a),
	...createTimelineSlice(...a),
	...createAlertsSlice(...a),
	...createIdentitySlice(...a),
}));

// ---------------------------------------------------------------------------
// Drives selectors
// ---------------------------------------------------------------------------

export const selectDrives = (s: RootState): Disk[] => Object.values(s.drives);

// Pool-level ZFS state by name (#209). Returns the stored map itself rather than
// deriving one, so subscribers do not re-render on every store commit.
export const selectPoolStatus = (s: RootState) => s.poolStatus;

export const selectDriveById =
	(id: number) =>
	(s: RootState): Disk | undefined =>
		s.drives[id];

export const selectLastUpdated = (s: RootState): Date | null => s.lastUpdated;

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

// ---------------------------------------------------------------------------
// Alerts selectors
// ---------------------------------------------------------------------------

// Active alerts, ordered for display: unacked first, then by severity
// (critical → warn → info), newest first — mirrors the server's list ordering.
const SEVERITY_RANK: Record<Alert['severity'], number> = { critical: 0, warn: 1, info: 2 };

export const selectAlerts = (s: RootState): Alert[] =>
	Object.values(s.alerts).sort(
		(a, b) =>
			Number(a.acked_at !== null) - Number(b.acked_at !== null) ||
			SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
			b.raised_at - a.raised_at,
	);

// ---------------------------------------------------------------------------
// Identity detail panel selectors (#171)
// ---------------------------------------------------------------------------

export const selectSelectedDetail = (s: RootState) => s.selectedDetail;

// The selected *identity*, or null when the panel is showing something else.
// Kept as its own selector so identity-only consumers (bar highlighting) do not
// have to know that other detail kinds exist.
export const selectSelectedIdentity = (s: RootState) =>
	s.selectedDetail?.kind === 'identity' ? s.selectedDetail : null;

// Just the id — the process track subscribes to this to paint the selected bar,
// and must not re-render every time the sibling count changes.
export const selectSelectedIdentityId = (s: RootState): number | null =>
	s.selectedDetail?.kind === 'identity' ? s.selectedDetail.id : null;

export const selectAlertCounts = (s: RootState): { total: number; unacked: number } => {
	const list = Object.values(s.alerts);
	return { total: list.length, unacked: list.filter(a => a.acked_at === null).length };
};
