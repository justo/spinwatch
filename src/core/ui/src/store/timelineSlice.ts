import type { StateCreator } from 'zustand';
import {
	api,
	type ActivitySession,
	type Coverage,
	type DiskState,
	type MaintenanceSpanDTO,
	type JobMatchDTO,
	type ScheduledMatchDTO,
	type WakeEvent,
} from '../api';
import { WINDOW_SECONDS } from '../lib/powerStates';
import type {
	TimelineSegment,
	TimelineWakeEvent,
	TimelineProcessEvent,
	TimelineBar,
	TimelineMaintenanceEvent,
	ScheduledMatch,
	JobMatch,
} from '@spinwatch/shared';
import { appendLiveSegment, buildSegments, rawToTimelineState } from '../components/timeline/lib/segments';
import type { TimeWindow } from '../components/timeline/lib/timeWindow';
import type { NowMarkerStyle } from '../components/timeline/NowMarker';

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
	/** How the live instant is drawn — see NowMarker. */
	nowMarkerStyle: NowMarkerStyle;
};

// The ACTIVITY sparkline is disabled: it only restated session overlap. Forced off,
// overriding any stored preference; the track code is kept.
const defaultTrackConfig: TrackConfig = {
	showSparkline: false,
	showProcessEvents: true,
	nowMarkerStyle: 'line',
};

function loadTracksFromStorage(): TrackConfig {
	try {
		const raw = localStorage.getItem('spinwatch:tracks');
		if (raw) return { ...defaultTrackConfig, ...JSON.parse(raw), showSparkline: false };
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
	/** Keep the right edge pinned to `dataAsOf` (#188). Any pan or zoom clears it. */
	follow: boolean;
}

const EMPTY_VIEW = { preset: null, hoverTime: null, hoverOrigin: null } as const;

// Follow is the one piece of view state that survives a reload, so a wall display
// comes back following. Keyed by group: the dashboard and the timeline page differ.
const FOLLOW_KEY = 'spinwatch:follow';

function loadFollow(): Record<string, boolean> {
	try {
		const raw = localStorage.getItem(FOLLOW_KEY);
		if (raw) return JSON.parse(raw) as Record<string, boolean>;
	} catch {}
	return {};
}

function saveFollow(views: Record<string, ViewState>): void {
	const out: Record<string, boolean> = {};
	for (const [group, v] of Object.entries(views)) if (v.follow) out[group] = true;
	try {
		localStorage.setItem(FOLLOW_KEY, JSON.stringify(out));
	} catch {}
}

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

export function toScheduledMatch(m: ScheduledMatchDTO | null | undefined): ScheduledMatch | null {
	if (!m) return null;
	return { kind: m.kind, taskId: m.task_id, name: m.name, schedule: m.schedule, firedAt: m.fired_at * 1000 };
}

export function toJobMatch(j: JobMatchDTO | null | undefined): JobMatch | null {
	if (!j) return null;
	return {
		method: j.method,
		description: j.description,
		initiator: j.initiator,
		user: j.user,
		startedAt: j.started_at * 1000,
		finishedAt: j.finished_at === null ? null : j.finished_at * 1000,
	};
}

// Continuous IO session (#84) → timeline-facing process bar (epoch ms).
// A maintenance span as a track bar (#210). Seconds → ms, and `open` is derived
// from a null end exactly as it is for a live IO session, so both kinds of bar
// answer "is this still running" the same way.
function toTimelineMaintenanceEvent(m: MaintenanceSpanDTO): TimelineMaintenanceEvent {
	return {
		kind: 'maintenance',
		id: m.id,
		pool: m.pool,
		operation: m.kind,
		startedAt: m.started_at * 1000,
		endedAt: m.ended_at === null ? null : m.ended_at * 1000,
		open: m.ended_at === null,
		wokeDisk: m.woke_disk === 1,
		scheduled: toScheduledMatch(m.scheduled),
		job: toJobMatch(m.job),
	};
}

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
		scheduled: toScheduledMatch(s.scheduled),
		job: toJobMatch(s.job),
	};
}

// The drives one timeline load covers. `key` is the history key — the drive's
// serial, or its device path for drives the probe couldn't read a serial from.
// `pool` is null for a drive that is not in a ZFS pool. That is not the same as
// "unknown": io_sessions are recorded per pool and the sampler drops IO that
// resolves to no pool, so a pool-less drive has no pool-scoped activity to ask
// for — the loader skips the request rather than filtering on a placeholder name
// the server has never heard of.
// `absentSince` is epoch ms of the drive's last sighting, or null while it is
// still being reported. buildSegments needs it to stop painting (#286).
export type TimelineDriveRef = { id: number; key: string; pool: string | null; absentSince: number | null };

export type TimelineSlice = {
	tracks: TrackConfig;
	sparklinePoints: SparklinePoint[];
	processEvents: ProcessEvent[];
	setTrackConfig: (config: Partial<TrackConfig>) => void;
	loadHistory: () => Promise<void>;
	// #13 — group view state + per-drive history
	views: Record<string, ViewState>;
	setView: (group: string, patch: Partial<ViewState>) => void;
	/**
	 * The follow rule (#188): slide a following group's window so its right edge
	 * sits at `at`, span unchanged. A no-op for a group that is not following.
	 */
	advanceFollow: (group: string, at: number) => void;
	history: Record<string, { segments: TimelineSegment[]; wakeEvents: TimelineWakeEvent[] }>;
	// Bars for the process track, per pool: continuous IO sessions and ZFS
	// maintenance spans merged at fetch time (#210). Merged here, not in the
	// selector — a selector that built the union per call would mint a new array
	// every render and loop forever.
	activityByPool: Record<string, TimelineBar[]>;
	/**
	 * The instant the timeline data currently in the store describes. Panels render
	 * their now-marker here rather than at a free-running `Date.now()`.
	 *
	 * The invariant: **`dataAsOf` moves only in the same store commit that moves the
	 * data.** A clock that ticked on its own put the marker ahead of the bars (a
	 * widening no-data hatch that snapped shut on the next fetch) or behind them (new
	 * bars, stationary marker) — the two were driven by different timers. Everything
	 * that can advance it — a completed load, a live SSE state change — advances it
	 * alongside the segments it learned about, so marker and bars always agree.
	 */
	dataAsOf: number;
	/**
	 * Load every drive's history for `window` and commit it in ONE `set`, so all the
	 * bars on the page repaint in a single React commit instead of popping in one
	 * drive at a time. `dataAsOf` is stamped from the clock at commit time — see the
	 * note there for why it deliberately isn't the caller's tick.
	 */
	loadTimelineWindow: (drives: TimelineDriveRef[], window: TimeWindow) => Promise<void>;
	/** Fold a live SSE state change into a drive's history (see appendLiveSegment). */
	applyLiveState: (key: string, at: number, rawState: string) => void;
};

export const createTimelineSlice: StateCreator<TimelineSlice, [], [], TimelineSlice> = set => {
	// Request sequencing for the timeline loader. A load fires on every window
	// commit (each pan, each wheel-zoom step) and on every clock tick, so several
	// can be in flight at once — and without sequencing a slow early response lands
	// after a fast later one and repaints the window the user already left. `seq`
	// stamps a generation: only the newest load may commit. `inflight` aborts the
	// superseded requests outright, so a drag doesn't leave a queue of dead fetches
	// competing with the live one for the connection pool.
	let seq = 0;
	let inflight: AbortController | null = null;

	return {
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
		dataAsOf: Date.now(),

		setView: (group, patch) =>
			set(state => {
				const prev = state.views[group] ?? { start: 0, end: 0, ...EMPTY_VIEW, follow: loadFollow()[group] === true };
				const views = { ...state.views, [group]: { ...prev, ...patch } };
				if (patch.follow !== undefined && patch.follow !== prev.follow) saveFollow(views);
				return { views };
			}),

		advanceFollow: (group, at) =>
			set(state => {
				const v = state.views[group];
				if (!v?.follow || v.end === at) return state;
				const span = v.end - v.start;
				return { views: { ...state.views, [group]: { ...v, start: at - span, end: at } } };
			}),

		loadTimelineWindow: async (drives, window) => {
			if (drives.length === 0) return;
			const gen = ++seq;
			inflight?.abort();
			const ctrl = new AbortController();
			inflight = ctrl;
			const { signal } = ctrl;

			const from = Math.floor(window.start / 1000);
			const to = Math.ceil(window.end / 1000);
			// Coverage is global and activity is per pool — fetching either once per
			// drive (as the per-drive fan-out did) is the same answer N times over.
			// Pool-less drives contribute no pool here (see TimelineDriveRef).
			const pools = [...new Set(drives.map(d => d.pool).filter((p): p is string => p !== null))];

			let coverage: Coverage[];
			let activity: ActivitySession[][];
			let maintenance: MaintenanceSpanDTO[][];
			let perDrive: { states: DiskState[]; events: WakeEvent[] }[];
			try {
				[coverage, activity, maintenance, perDrive] = await Promise.all([
					api.getCoverage({ from, to }, signal),
					Promise.all(pools.map(p => api.getActivity({ pool: p, from, to }, signal))),
					Promise.all(pools.map(p => api.getMaintenance({ pool: p, from, to }, signal))),
					Promise.all(
						drives.map(async d => {
							const [states, events] = await Promise.all([
								api.getDiskStates(d.id, { from, to }, signal),
								api.getEvents({ disk_id: d.id, from, to }, signal),
							]);
							return { states, events };
						}),
					),
				]);
			} catch {
				// Aborted by a newer load, or the API is unreachable. Nothing to paint —
				// but if this is still the current load, advance the clock anyway so a
				// transient failure doesn't freeze the now-marker. The data then reads as
				// what it is: stale, with the no-data hatch widening behind the marker.
				if (gen === seq) set(state => ({ dataAsOf: Math.max(state.dataAsOf, Date.now()) }));
				return;
			}
			if (gen !== seq) return; // a newer load owns the view

			const history: TimelineSlice['history'] = {};
			drives.forEach((d, i) => {
				const r = perDrive[i];
				if (!r) return;
				history[d.key] = {
					segments: buildSegments(r.states, coverage, window.end, d.absentSince),
					wakeEvents: r.events.map(toWakeEvent),
				};
			});
			const activityByPool: TimelineSlice['activityByPool'] = {};
			pools.forEach((p, i) => {
				activityByPool[p] = [
					...(maintenance[i] ?? []).map(toTimelineMaintenanceEvent),
					...(activity[i] ?? []).map(toTimelineProcessEvent),
				];
			});

			// One commit for the whole page: every panel's bars and the now-marker move
			// together, which is the whole point of batching the fan-out.
			//
			// The clock is read HERE, not taken from the caller. It used to be the render
			// tick that scheduled the load, which is the same instant only for the
			// periodic refresh. A pan or zoom refires the load off a window change while
			// the tick still holds its old value, so `Math.max` saw nothing newer and the
			// marker froze — while these very bars jumped to live data in the same
			// commit. Stamping at commit time is what actually means "as of when this
			// data arrived", for every trigger.
			set(state => ({
				history: { ...state.history, ...history },
				activityByPool: { ...state.activityByPool, ...activityByPool },
				dataAsOf: Math.max(state.dataAsOf, Date.now()),
			}));
		},

		applyLiveState: (key, at, rawState) =>
			set(state => {
				const prev = state.history[key];
				// Nothing loaded for this drive yet — there is no tail to extend, and the
				// pending load will bring the real history in a moment.
				if (!prev) return state;
				const segments = appendLiveSegment(prev.segments, at, rawToTimelineState(rawState));
				if (segments === prev.segments) return state;
				return {
					history: { ...state.history, [key]: { ...prev, segments } },
					// We now have evidence up to `at`, so the marker earns its step forward
					// in the same commit that extends the bar.
					dataAsOf: Math.max(state.dataAsOf, at),
				};
			}),
	};
};
