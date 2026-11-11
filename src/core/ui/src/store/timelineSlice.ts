import type { StateCreator } from 'zustand';
import {
	api,
	type ActivityItemDTO,
	type ActivitySession,
	type MaintenanceSpanDTO,
	type ScheduledMatchDTO,
	type WakeActivityDTO,
} from '../api';
import type {
	TimelineProcessEvent,
	TimelineBar,
	TimelineCauseEvent,
	TimelineMaintenanceEvent,
	ScheduledMatch,
	PlatterIoResponse,
	ChangeMarker,
	TimelineStatesResponse,
} from '@spinwatch/shared';
import { CAUSE_SOURCES, rawToTimelineState } from '@spinwatch/shared';
import {
	UNKNOWN,
	appendChange,
	codeOf,
	seriesFromTiles,
	type DiskTile,
	type StateSeries,
} from '../components/timeline/lib/stateSeries';
import type { TimeWindow } from '../components/timeline/lib/timeWindow';
import type { NowMarkerStyle } from '../components/timeline/NowMarker';
import type { CauseKey } from '../components/timeline/lib/causeMatch';
import { toPlatterIoData, type PlatterIoData } from '../components/timeline/lib/platterIo';
import { OVERSCAN } from '../components/timeline/hooks/useTimeScale';

export type TrackConfig = {
	showSparkline: boolean;
	showProcessEvents: boolean;
	showPlatterIo: boolean;
	/** How the live instant is drawn — see NowMarker. */
	nowMarkerStyle: NowMarkerStyle;
};

// The ACTIVITY sparkline is disabled: it only restated session overlap. Forced off,
// overriding any stored preference; the track code is kept.
const defaultTrackConfig: TrackConfig = {
	showSparkline: false,
	showProcessEvents: true,
	showPlatterIo: true,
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

export function toScheduledMatch(m: ScheduledMatchDTO | null | undefined): ScheduledMatch | null {
	if (!m) return null;
	return { kind: m.kind, taskId: m.task_id, name: m.name, schedule: m.schedule, firedAt: m.fired_at * 1000 };
}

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
	};
}

const CONFIDENCES = new Set(['high', 'medium', 'low']);

// A wake no session or span carries. File IO keeps its process, so it opens the
// process panel like any session; anything else is a cause with no process.
function toTimelineWakeBar(w: WakeActivityDTO): TimelineProcessEvent | TimelineCauseEvent {
	const base = {
		id: w.id,
		pool: w.pool,
		startedAt: w.first_event_at * 1000,
		endedAt: w.last_event_at * 1000,
		open: false,
		wokeDisk: true,
		scheduled: toScheduledMatch(w.scheduled),
	};
	if ((CAUSE_SOURCES as readonly string[]).includes(w.source)) {
		return {
			...base,
			kind: 'cause',
			source: w.source as TimelineCauseEvent['source'],
			name: w.process_name,
			detail: w.detail,
			confidence: CONFIDENCES.has(w.confidence) ? (w.confidence as TimelineCauseEvent['confidence']) : 'unknown',
		};
	}
	return {
		...base,
		process: w.process_name,
		rawProcess: w.raw_process_name && w.raw_process_name !== w.process_name ? w.raw_process_name : null,
		knownCause: w.known_cause,
		identityId: w.identity_id,
		containerName: w.container_name || null,
		containerImage: w.container_image || null,
		composeProject: w.compose_project || null,
		composeService: w.compose_service || null,
		dataset: w.dataset,
		activeSeconds: w.last_event_at - w.first_event_at,
		readCount: w.read_count,
		writeCount: w.write_count,
		fromWake: true,
	};
}

function toTimelineBar(item: ActivityItemDTO): TimelineBar {
	switch (item.type) {
		case 'maintenance':
			return toTimelineMaintenanceEvent(item);
		case 'wake':
			return toTimelineWakeBar(item);
		default:
			return toTimelineProcessEvent(item);
	}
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
	setTrackConfig: (config: Partial<TrackConfig>) => void;
	// #13 — group view state + per-drive history
	views: Record<string, ViewState>;
	setView: (group: string, patch: Partial<ViewState>) => void;
	/**
	 * The follow rule (#188): slide a following group's window so its right edge
	 * sits at `at`, span unchanged. A no-op for a group that is not following.
	 */
	advanceFollow: (group: string, at: number) => void;
	// Per drive, keyed by serial (or device): power history over the loaded window (#463).
	stateSeries: Record<string, StateSeries>;
	// Bars for the activity lane, per pool, as /activity serves them: sessions,
	// maintenance spans and every wake cause neither carries.
	activityByPool: Record<string, TimelineBar[]>;
	// Per drive, keyed like `history` (#402).
	platterIoByDrive: Record<string, PlatterIoData>;
	// Every change marker in the loaded window (#428); panels pick their own.
	changeMarkers: ChangeMarker[];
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
	loadTimelineWindow: (drives: TimelineDriveRef[], window: TimeWindow, view?: TimeWindow) => Promise<void>;
	/** Fold a live SSE state change into a drive's history (see appendLiveSegment). */
	applyLiveState: (key: string, at: number, rawState: string) => void;
	/** The Wake Causes row under the cursor, per group: its bars light, the rest dim. */
	causeHighlight: Record<string, CauseKey | null>;
	setCauseHighlight: (group: string, key: CauseKey | null) => void;
};

// The visible window sets the resolution; the request covers the panels' overscan.
// Null on any failure or an unexpected body, which costs only the platter lane.
async function loadPlatter(
	drives: TimelineDriveRef[],
	view: TimeWindow,
	signal: AbortSignal,
): Promise<Record<string, PlatterIoData> | null> {
	const span = view.end - view.start;
	const margin = span * OVERSCAN;
	try {
		const res: PlatterIoResponse = await api.getPlatterIo(
			{
				from: Math.floor((view.start - margin) / 1000),
				to: Math.ceil((view.end + margin) / 1000),
				span: Math.ceil(span / 1000),
			},
			signal,
		);
		if (!Array.isArray(res?.disks)) return null;
		const byId = new Map(res.disks.map(d => [d.disk_id, d.steps]));
		const out: Record<string, PlatterIoData> = {};
		for (const d of drives) out[d.key] = toPlatterIoData(res, byId.get(d.id) ?? []);
		return out;
	} catch {
		return null;
	}
}

// Tile size and per-request limits for GET /api/timeline/states (#462).
export const TILE_SECONDS = 6 * 3600;
const TILES_PER_REQUEST = 32;
const DISKS_PER_REQUEST = 64;

const chunk = <T>(xs: T[], size: number): T[][] =>
	Array.from({ length: Math.ceil(xs.length / size) }, (_, i) => xs.slice(i * size, (i + 1) * size));

// Every drive's power history for the tile-aligned run covering `window`, each tile
// opening on its own start (#460's drawing rules), so a window holding any number
// of changes reads true end to end. Throws on a failed or malformed answer.
async function loadStates(
	drives: TimelineDriveRef[],
	window: TimeWindow,
	signal: AbortSignal,
): Promise<Record<string, StateSeries>> {
	const first = Math.floor(window.start / 1000 / TILE_SECONDS);
	const last = Math.max(first + 1, Math.ceil(window.end / 1000 / TILE_SECONDS));
	const starts = Array.from({ length: last - first }, (_, i) => (first + i) * TILE_SECONDS);
	const runs = chunk(starts, TILES_PER_REQUEST);
	const groups = chunk(drives, DISKS_PER_REQUEST);
	const answers = await Promise.all(
		runs.flatMap(run =>
			groups.map(group =>
				api.getStateTiles(
					{ disks: group.map(d => d.id), from: run[0]!, to: run[run.length - 1]! + TILE_SECONDS, tile: TILE_SECONDS },
					signal,
				),
			),
		),
	);

	const tiles = new Map<number, (DiskTile | null)[]>(drives.map(d => [d.id, starts.map(() => null)]));
	const coverage: [number, number][] = [];
	const seenCoverage = new Set<number>();
	let settledTo = Infinity;
	for (const answer of answers) {
		if (!isStatesResponse(answer)) throw new Error('malformed state tiles');
		const codes = answer.states.map(codeOf);
		// An index outside the table must read unknown: a typed array stores
		// `undefined` as 0, which is `active`.
		const code = (i: number) => codes[i] ?? UNKNOWN;
		settledTo = Math.min(settledTo, answer.settled_to);
		for (const tile of answer.tiles) {
			const index = (tile.from - starts[0]!) / TILE_SECONDS;
			if (!Number.isInteger(index)) continue;
			if (!seenCoverage.has(tile.from)) {
				seenCoverage.add(tile.from);
				for (const [a, b] of tile.coverage) coverage.push([(tile.from + a) * 1000, (tile.from + b) * 1000]);
			}
			for (const [id, disk] of Object.entries(tile.disks)) {
				const row = tiles.get(Number(id));
				if (!row || index < 0 || index >= row.length) continue;
				row[index] = {
					start: disk.start === null ? null : code(disk.start),
					t: disk.t.map(t => (tile.from + t) * 1000),
					s: disk.s.map(code),
					truncated: disk.truncated,
				};
			}
		}
	}
	const end = starts[starts.length - 1]! + TILE_SECONDS;
	const out: Record<string, StateSeries> = {};
	for (const d of drives) {
		out[d.key] = seriesFromTiles({
			from: starts[0]! * 1000,
			tileMs: TILE_SECONDS * 1000,
			tiles: tiles.get(d.id)!,
			coverage,
			open: end > settledTo,
			absentSince: d.absentSince,
		});
	}
	return out;
}

function isStatesResponse(x: unknown): x is TimelineStatesResponse {
	const r = x as TimelineStatesResponse | null;
	return !!r && Array.isArray(r.tiles) && Array.isArray(r.states) && typeof r.settled_to === 'number';
}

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
		setTrackConfig: config => {
			set(state => {
				const merged: TrackConfig = { ...state.tracks, ...config };
				localStorage.setItem('spinwatch:tracks', JSON.stringify(merged));
				return { tracks: merged };
			});
		},

		views: {},
		causeHighlight: {},
		setCauseHighlight: (group, key) => set(state => ({ causeHighlight: { ...state.causeHighlight, [group]: key } })),
		stateSeries: {},
		activityByPool: {},
		platterIoByDrive: {},
		changeMarkers: [],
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

		loadTimelineWindow: async (drives, window, view = window) => {
			if (drives.length === 0) return;
			const gen = ++seq;
			inflight?.abort();
			const ctrl = new AbortController();
			inflight = ctrl;
			const { signal } = ctrl;

			const from = Math.floor(window.start / 1000);
			const to = Math.ceil(window.end / 1000);
			// Activity is per pool, not per drive (#139). Pool-less drives contribute no
			// pool here (see TimelineDriveRef).
			const pools = [...new Set(drives.map(d => d.pool).filter((p): p is string => p !== null))];

			let activity: ActivityItemDTO[][];
			let stateSeries: TimelineSlice['stateSeries'];
			// Its own request and commit: the slowest query here, and only enrichment.
			const platterDone = loadPlatter(drives, view, signal).then(platterIoByDrive => {
				if (platterIoByDrive && gen === seq) {
					set(state => ({ platterIoByDrive: { ...state.platterIoByDrive, ...platterIoByDrive } }));
				}
			});

			// Enrichment like the platter lane: a failure costs only the marker lines.
			const markersDone = Promise.resolve()
				.then(() => api.getChangeMarkers({ from, to }, signal))
				.then(changeMarkers => {
					if (Array.isArray(changeMarkers) && gen === seq) set({ changeMarkers });
				})
				.catch(() => {});

			try {
				[activity, stateSeries] = await Promise.all([
					Promise.all(pools.map(p => api.getActivity({ pool: p, from, to }, signal))),
					loadStates(drives, window, signal),
				]);
			} catch {
				// Aborted by a newer load, or the API is unreachable. Nothing to paint —
				// but if this is still the current load, advance the clock anyway so a
				// transient failure doesn't freeze the now-marker. The data then reads as
				// what it is: stale, with the no-data hatch widening behind the marker.
				if (gen === seq) set(state => ({ dataAsOf: Math.max(state.dataAsOf, Date.now()) }));
				await Promise.all([platterDone, markersDone]);
				return;
			}
			if (gen !== seq) return; // a newer load owns the view

			const activityByPool: TimelineSlice['activityByPool'] = {};
			pools.forEach((p, i) => {
				activityByPool[p] = (activity[i] ?? []).map(toTimelineBar);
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
				stateSeries: { ...state.stateSeries, ...stateSeries },
				activityByPool: { ...state.activityByPool, ...activityByPool },
				dataAsOf: Math.max(state.dataAsOf, Date.now()),
			}));
			await Promise.all([platterDone, markersDone]);
		},

		applyLiveState: (key, at, rawState) =>
			set(state => {
				const prev = state.stateSeries[key];
				// Nothing loaded for this drive yet — there is no tail to extend, and the
				// pending load will bring the real history in a moment.
				if (!prev) return state;
				const next = appendChange(prev, at, rawToTimelineState(rawState));
				if (next === prev) return state;
				return {
					stateSeries: { ...state.stateSeries, [key]: next },
					// We now have evidence up to `at`, so the marker earns its step forward
					// in the same commit that extends the bar.
					dataAsOf: Math.max(state.dataAsOf, at),
				};
			}),
	};
};
