import { create } from 'zustand';
import { createDrivesSlice, type DrivesSlice } from './drivesSlice';
import { createConnectionSlice, type ConnectionSlice } from './connectionSlice';
import { createTimelineSlice, type TimelineSlice, type ViewState } from './timelineSlice';
import { createAlertsSlice, type AlertsSlice } from './alertsSlice';
import { createIdentitySlice, type IdentitySlice } from './identitySlice';
import { createDashboardSlice, type DashboardSlice } from './dashboardSlice';
import { createSettingsSlice, type SettingsSlice } from './settingsSlice';
import type { Disk, Alert } from '../api';

export type RootState = DrivesSlice &
	ConnectionSlice &
	TimelineSlice &
	AlertsSlice &
	IdentitySlice &
	DashboardSlice &
	SettingsSlice;

export const useStore = create<RootState>()((...a) => ({
	...createDrivesSlice(...a),
	...createConnectionSlice(...a),
	...createTimelineSlice(...a),
	...createAlertsSlice(...a),
	...createIdentitySlice(...a),
	...createDashboardSlice(...a),
	...createSettingsSlice(...a),
}));

export const selectDrives = (s: RootState): Disk[] => Object.values(s.drives);

// Pool-level ZFS state by name (#209). Returns the stored map itself rather than
// deriving one, so subscribers do not re-render on every store commit.
export const selectPoolStatus = (s: RootState) => s.poolStatus;

export const selectDriveById =
	(id: number) =>
	(s: RootState): Disk | undefined =>
		s.drives[id];

export const selectLastUpdated = (s: RootState): Date | null => s.lastUpdated;

export const selectConnectionStatus = (s: RootState) => s.connectionStatus;

export const selectConnectionStale = (s: RootState) => s.connectionStale;

export const selectTracks = (s: RootState) => s.tracks;

export const selectView =
	(group: string) =>
	(s: RootState): ViewState | undefined =>
		s.views[group];

export const selectCauseHighlight = (group: string | undefined) => (s: RootState) =>
	group ? (s.causeHighlight[group] ?? null) : null;

export const selectSeries = (serial: string) => (s: RootState) => s.stateSeries[serial];

export const selectActivity = (pool: string) => (s: RootState) => s.activityByPool[pool] ?? [];

// Active alerts, ordered for display: unacked first, then by severity
// (critical → warn → info), newest first — mirrors the server's list ordering.
const SEVERITY_RANK: Record<Alert['severity'], number> = { critical: 0, warn: 1, info: 2 };

const isGlobal = (a: Alert) => a.surface !== 'inline';

export const selectAlerts = (s: RootState): Alert[] =>
	Object.values(s.alerts)
		.filter(isGlobal)
		.sort(
			(a, b) =>
				Number(a.acked_at !== null) - Number(b.acked_at !== null) ||
				SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
				b.raised_at - a.raised_at,
		);

// Inline alerts about one drive, for its row in the pool panel.
export const selectDiskAlerts =
	(diskId: number) =>
	(s: RootState): Alert[] =>
		Object.values(s.alerts).filter(a => a.surface === 'inline' && a.disk_id === diskId);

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
	const list = Object.values(s.alerts).filter(isGlobal);
	return { total: list.length, unacked: list.filter(a => a.acked_at === null).length };
};
