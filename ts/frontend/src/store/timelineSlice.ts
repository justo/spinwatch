import type { StateCreator } from 'zustand';
import { api, type ActivitySession, type WakeEvent } from '../api';
import { WINDOW_SECONDS } from '../lib/powerStates';
import type { TimelineSegment, TimelineWakeEvent, TimelineProcessEvent } from '@spinwatch/shared';
import { buildSegments } from '../components/timeline/lib/segments';
import type { TimeWindow } from '../components/timeline/lib/timeWindow';

export type SparklinePoint = never;

// A process-activity span for the timeline's ProcessActivityTrack (#13/#84): one
// continuous run of IO from an identity over a pool, sourced from io_sessions.
export type ProcessEvent = {
	id: number;
	pool: string;
	process: string;
	containerName: string;
	startedAt: number;
	endedAt: number;
	activeSeconds: number;
	open: boolean;
};

function toProcessEvent(s: ActivitySession): ProcessEvent {
	return {
		id: s.id,
		pool: s.pool,
		process: s.process_name,
		containerName: s.container_name,
		startedAt: s.started_at,
		endedAt: s.ended_at,
		activeSeconds: s.active_seconds,
		open: s.open === 1,
	};
}

export type TrackConfig = {
	showSparkline: boolean;
	showProcessEvents: boolean;
};

const defaultTrackConfig: TrackConfig = {
	showSparkline: true,
	showProcessEvents: true,
};

function loadTracksFromStorage(): TrackConfig {
	try {
		const raw = localStorage.getItem('spinwatch:tracks');
		if (raw) return { ...defaultTrackConfig, ...JSON.parse(raw) };
	} catch {}
	return defaultTrackConfig;
}

// Per-group shared view state (#12/#13): zoom/scroll window + crosshair, mirrored
// across every DriveTimelinePanel sharing the group. hoverOrigin records where the
// cursor physically is, so secondary tracks can tell themselves apart from the one
// the user is actually pointing at.
export interface ViewState {
	start: number;
	end: number;
	preset: string | null;
	hoverTime: number | null;
	hoverOrigin: { panel: string; track: string } | null;
}

const EMPTY_VIEW = { preset: null, hoverTime: null, hoverOrigin: null } as const;

// Pool wake (#23) → timeline wake marker (epoch ms). `attribution_confidence` may
// be 'unknown'/null when nothing is attributed; treat that as low-confidence.
function toWakeEvent(e: WakeEvent): TimelineWakeEvent {
	const c = e.attribution_confidence;
	return {
		at: e.woken_at * 1000,
		waker: e.waker_process ?? e.container_name ?? 'unknown',
		confidence: c === 'high' || c === 'medium' ? c : 'low',
	};
}

// Continuous IO session (#84) → timeline-facing process bar (epoch ms).
function toTimelineProcessEvent(s: ActivitySession): TimelineProcessEvent {
	return {
		id: s.id,
		pool: s.pool,
		process: s.process_name,
		// Only carried when it actually differs — "smbd (smbd)" helps nobody.
		rawProcess: s.raw_process && s.raw_process !== s.process_name ? s.raw_process : null,
		knownCause: s.known_cause,
		identityId: s.identity_id,
		containerName: s.container_name,
		// Empty string and null both mean "nothing to show" downstream; collapse
		// them here so the rendering side has one case to handle.
		containerImage: s.container_image || null,
		composeProject: s.compose_project || null,
		composeService: s.compose_service || null,
		dataset: s.dataset,
		startedAt: s.started_at * 1000,
		endedAt: s.open === 1 ? null : s.ended_at * 1000,
		activeSeconds: s.active_seconds,
		readCount: s.read_count,
		writeCount: s.write_count,
		open: s.open === 1,
		wokeDisk: s.woke_disk === 1,
	};
}

export type TimelineSlice = {
	tracks: TrackConfig;
	sparklinePoints: SparklinePoint[];
	processEvents: ProcessEvent[];
	setTrackConfig: (config: Partial<TrackConfig>) => void;
	loadHistory: () => Promise<void>;
	// #13 — group view state + per-drive history
	views: Record<string, ViewState>;
	setView: (group: string, patch: Partial<ViewState>) => void;
	history: Record<string, { segments: TimelineSegment[]; wakeEvents: TimelineWakeEvent[] }>;
	activityByPool: Record<string, TimelineProcessEvent[]>;
	loadDriveHistory: (diskId: number, serial: string, pool: string, window: TimeWindow) => Promise<void>;
};

export const createTimelineSlice: StateCreator<TimelineSlice, [], [], TimelineSlice> = set => ({
	tracks: loadTracksFromStorage(),
	sparklinePoints: [],
	processEvents: [],
	setTrackConfig: config => {
		set(state => {
			const merged: TrackConfig = { ...state.tracks, ...config };
			localStorage.setItem('spinwatch:tracks', JSON.stringify(merged));
			return { tracks: merged };
		});
	},
	loadHistory: async () => {
		const now = Math.floor(Date.now() / 1000);
		try {
			const sessions = await api.getActivity({ from: now - WINDOW_SECONDS, to: now });
			set({ processEvents: sessions.map(toProcessEvent) });
		} catch {
			// Feature off, or API unreachable — leave the track empty rather than error.
		}
	},

	views: {},
	history: {},
	activityByPool: {},

	setView: (group, patch) =>
		set(state => {
			const prev = state.views[group] ?? { start: 0, end: 0, ...EMPTY_VIEW };
			return { views: { ...state.views, [group]: { ...prev, ...patch } } };
		}),

	loadDriveHistory: async (diskId, serial, pool, window) => {
		const from = Math.floor(window.start / 1000);
		const to = Math.ceil(window.end / 1000);
		try {
			const [states, coverage, sessions, events] = await Promise.all([
				api.getDiskStates(diskId, { from, to }),
				api.getCoverage({ from, to }),
				api.getActivity({ pool, from, to }),
				api.getEvents({ disk_id: diskId }),
			]);
			const segments = buildSegments(states, coverage, window.end);
			const wakeEvents = events.map(toWakeEvent);
			set(state => ({
				history: { ...state.history, [serial]: { segments, wakeEvents } },
				activityByPool: { ...state.activityByPool, [pool]: sessions.map(toTimelineProcessEvent) },
			}));
		} catch {
			// feature off / unreachable — leave history empty rather than throw
		}
	},
});
