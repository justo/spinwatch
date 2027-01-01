import { isPreview } from '../previewMode';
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
	Tier,
	TimelineProcessEvent,
	TimelineBar,
	TimelineCauseEvent,
	TimelineMaintenanceEvent,
	ScheduledMatch,
	PlatterIoResponse,
	ChangeMarker,
	TimelineWake,
} from '@spinwatch/shared';
import { CAUSE_SOURCES, isActorSource, rawToTimelineState } from '@spinwatch/shared';
import type { StateSeries } from '../components/timeline/lib/stateSeries';
import { TileCache } from './stateTiles';
import type { TimeWindow } from '../components/timeline/lib/timeWindow';
import type { NowMarkerStyle } from '../components/timeline/NowMarker';
import type { CauseKey } from '../components/timeline/lib/causeMatch';
import { toPlatterIoData, type PlatterIoData } from '../components/timeline/lib/platterIo';
import { upsertWake, type HeldWakes } from '../components/timeline/lib/wakes';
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

export function loadTracksFromStorage(): TrackConfig {
	try {
		const raw = localStorage.getItem('spinwatch:tracks');
		if (raw) return { ...defaultTrackConfig, ...JSON.parse(raw), showSparkline: false };
	} catch {}
	return defaultTrackConfig;
}

// Per-group shared view state (#12/#13): zoom/scroll window + crosshair, mirrored
// across every timeline panel sharing the group. hoverOrigin records where the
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
		if (!isPreview) localStorage.setItem(FOLLOW_KEY, JSON.stringify(out));
	} catch {}
}

export function toScheduledMatch(m: ScheduledMatchDTO | null | undefined): ScheduledMatch | null {
	if (!m) return null;
	return {
		kind: m.kind,
		taskId: m.task_id,
		name: m.name,
		schedule: m.schedule,
		firedAt: m.fired_at * 1000,
		...(m.running && { running: m.running }),
	};
}

// A maintenance span as a track bar (#210). Seconds → ms. A null end is still running.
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
		// The last I/O seen, even while open: an open session may already be idle.
		endedAt: s.ended_at * 1000,
		activeSeconds: s.active_seconds,
		readCount: s.read_count,
		writeCount: s.write_count,
		open: s.open === 1,
		wakePending: s.woke_disk ? undefined : s.wake_pending,
		wokeDisk: s.woke_disk === 1,
		wakeEvidence: (s.wake_evidence ?? []).flatMap(actorEvidence),
		wakeReadMissCount: s.wake_evidence?.reduce((sum, e) => sum + (e.miss_count ?? 0), 0),
		wakeEventIds: s.wake_event_ids,
		scheduled: toScheduledMatch(s.scheduled),
	};
}

function confidence(value: string): TimelineCauseEvent['confidence'] {
	return value === 'high' || value === 'medium' || value === 'low' ? value : 'unknown';
}

function actorEvidence({
	source,
	confidence: level,
	detail,
}: {
	source: string;
	confidence: string;
	detail: string | null;
}) {
	return isActorSource(source) ? [{ source, confidence: confidence(level), detail }] : [];
}

// A wake no session or span carries. An actor keeps its process, so it opens the
// process panel like any session; anything else is a cause with no process.
export function toTimelineWakeBar(w: WakeActivityDTO): TimelineProcessEvent | TimelineCauseEvent {
	const base = {
		id: w.id,
		pool: w.pool,
		startedAt: w.first_event_at * 1000,
		endedAt: w.last_event_at * 1000,
		open: false,
		wokeDisk: true,
		scheduled: toScheduledMatch(w.scheduled),
		wakeEventIds: w.wake_event_ids,
	};
	if ((CAUSE_SOURCES as readonly string[]).includes(w.source)) {
		return {
			...base,
			kind: 'cause',
			wokeDisk: !w.possible_cause || w.source === 'txg',
			source: w.source as TimelineCauseEvent['source'],
			name: w.process_name,
			detail: w.detail,
			confidence: confidence(w.confidence),
			possibleCause: w.possible_cause,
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
		...(isActorSource(w.source) && { wakeSource: w.source }),
		wakeEvidence: actorEvidence(w),
	};
}

export function toTimelineBar(item: ActivityItemDTO): TimelineBar {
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
	/** Moves with every commit of tile data, so readers of their own range re-read. */
	tileVersion: number;
	/** Hold `range` for `owner` in the tile cache and fetch what is missing (#467). */
	watchSeries: (owner: string, drives: TimelineDriveRef[], range: TimeWindow) => void;
	unwatchSeries: (owner: string) => void;
	/** Each drive's history over `range` from what the cache holds; unknown where it holds nothing. */
	readSeries: (drives: TimelineDriveRef[], range: TimeWindow) => StateSeries[];
	// Bars for the activity lane, per pool, as /activity serves them: sessions,
	// maintenance spans and every wake cause neither carries.
	activityByPool: Record<string, TimelineBar[]>;
	// Per drive, keyed like `history` (#402).
	platterIoByDrive: Record<string, PlatterIoData>;
	// Every change marker in the loaded window (#428); panels pick their own.
	changeMarkers: ChangeMarker[];
	// Null until a load lands.
	wakes: HeldWakes | null;
	/** Fold a wake, or a drive joining one, from the live stream into what is held. */
	applyLiveWake: (wake: TimelineWake) => void;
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
	timelineError: boolean;
	timelineStale: boolean;
	timelinePending: boolean;
	markerRefreshFailed: boolean;
	platterRefreshFailed: boolean;
	wakeRefreshFailed: boolean;
	retryTimeline: () => void;
	/**
	 * Load every drive's history for `window` and commit it in ONE `set`, so all the
	 * bars on the page repaint in a single React commit instead of popping in one
	 * drive at a time. `dataAsOf` is stamped from the clock at commit time — see the
	 * note there for why it deliberately isn't the caller's tick.
	 */
	loadTimelineWindow: (drives: TimelineDriveRef[], window: TimeWindow, view?: TimeWindow) => Promise<void>;
	/** Fold a live SSE state change into a drive's history. */
	applyLiveState: (key: string, at: number, rawState: string, tier: Tier) => void;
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

// A view ending this close to now is loaded through now: a following view's end trails the clock by up to a tick.
const WAKES_OPEN_SLACK_MS = 60_000;

// The cache's tile size (#464): a constant, part of every tile's identity.
export const TILE_SECONDS = 6 * 3600;

const requestFrame = (cb: () => void): (() => void) => {
	if (typeof requestAnimationFrame === 'function') {
		const id = requestAnimationFrame(cb);
		return () => cancelAnimationFrame(id);
	}
	const id = setTimeout(cb, 16);
	return () => clearTimeout(id);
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

	// Wakes streamed since the newest load began, which its answer may predate.
	let liveWakes: TimelineWake[] = [];

	// Drive power history comes from the tile cache (#464). Tiles that land between
	// loads are committed once per frame, every drive together (#186), and the
	// assembly is reused until the cache or the loaded range changes.
	type Loaded = { drives: TimelineDriveRef[]; range: TimeWindow };
	let loaded: Loaded | null = null;
	let assembled: { version: number; loaded: Loaded; series: Record<string, StateSeries> } | null = null;
	let cancelFrame: (() => void) | null = null;
	let liveLanded = false;
	const assemble = (): Record<string, StateSeries> => {
		if (!loaded) return {};
		if (assembled && assembled.version === cache.version && assembled.loaded === loaded) return assembled.series;
		const series: Record<string, StateSeries> = {};
		for (const d of loaded.drives) series[d.key] = cache.series(d.id, loaded.range, d.absentSince);
		assembled = { version: cache.version, loaded, series };
		return series;
	};
	const takeFrame = (): boolean => {
		cancelFrame?.();
		cancelFrame = null;
		const live = liveLanded;
		liveLanded = false;
		return live;
	};
	const commitStates = () => {
		const live = takeFrame();
		set(state => ({
			stateSeries: { ...state.stateSeries, ...assemble() },
			tileVersion: state.tileVersion + 1,
			...(live ? { dataAsOf: Math.max(state.dataAsOf, Date.now()) } : {}),
		}));
	};
	const cache = new TileCache({
		tileSeconds: TILE_SECONDS,
		fetchTiles: (q, signal) => api.getStateTiles(q, signal),
		onChange: ({ live }) => {
			liveLanded ||= live;
			cancelFrame ??= requestFrame(commitStates);
		},
		warn: message => console.warn(message),
	});

	return {
		tracks: loadTracksFromStorage(),
		setTrackConfig: config => {
			set(state => {
				const merged: TrackConfig = { ...state.tracks, ...config };
				try {
					if (!isPreview) localStorage.setItem('spinwatch:tracks', JSON.stringify(merged));
				} catch {
					// storage blocked: the toggle still applies for this session
				}
				return { tracks: merged };
			});
		},

		views: {},
		causeHighlight: {},
		setCauseHighlight: (group, key) => set(state => ({ causeHighlight: { ...state.causeHighlight, [group]: key } })),
		stateSeries: {},
		tileVersion: 0,
		watchSeries: (owner, drives, range) => {
			cache.register(owner, [...new Set(drives.map(d => d.id))], { start: Math.max(0, range.start), end: range.end });
			void cache.pump();
		},
		unwatchSeries: owner => cache.unregister(owner),
		readSeries: (drives, range) => drives.map(d => cache.series(d.id, range, d.absentSince)),
		activityByPool: {},
		platterIoByDrive: {},
		changeMarkers: [],
		wakes: null,
		applyLiveWake: wake => {
			liveWakes = upsertWake(liveWakes, wake);
			set(state => (state.wakes ? { wakes: { ...state.wakes, events: upsertWake(state.wakes.events, wake) } } : state));
		},
		dataAsOf: Date.now(),
		timelineError: false,
		timelineStale: false,
		timelinePending: false,
		markerRefreshFailed: false,
		platterRefreshFailed: false,
		wakeRefreshFailed: false,
		retryTimeline: () => cache.retryFailures(),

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
			set({ timelinePending: true });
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

			// The window plus an overscan margin each side (the panels paint it), and
			// each drive's live tile on its own: the status readouts read `now` whatever
			// the view (#473). Tiles between the two are never asked for and read unknown.
			const now = Date.now();
			const ids = [...new Set(drives.map(d => d.id))];
			const margin = (view.end - view.start) * OVERSCAN;
			const range = {
				start: Math.max(0, window.start - margin),
				end: Math.min(window.end + margin, Math.max(window.end, now)),
			};
			cache.register('loader', ids, range, view);
			// `now + 1`: on a tile boundary, `now` is the first instant of the next tile.
			cache.register('loader-live', ids, { start: Math.max(0, now - 1), end: now + 1 });
			loaded = { drives, range: { start: range.start, end: Math.max(window.end, now + 1) } };
			// Its own request and commit: the slowest query here, and only enrichment.
			const platterDone = loadPlatter(drives, view, signal).then(platterIoByDrive => {
				if (gen !== seq) return;
				if (platterIoByDrive) {
					set(state => ({
						platterIoByDrive: { ...state.platterIoByDrive, ...platterIoByDrive },
						platterRefreshFailed: false,
					}));
				} else {
					set(state => ({ platterRefreshFailed: drives.some(d => d.key in state.platterIoByDrive) }));
				}
			});

			const markersDone = Promise.resolve()
				.then(() => api.getChangeMarkers({ from, to }, signal))
				.then(changeMarkers => {
					if (gen !== seq) return;
					if (!Array.isArray(changeMarkers)) throw new Error('Unexpected marker response.');
					set({ changeMarkers, markerRefreshFailed: false });
				})
				.catch(() => {
					if (gen === seq) set({ markerRefreshFailed: true });
				});

			const wakesFrom = Math.floor((view.start - margin) / 1000);
			const wakesTo =
				view.end + margin + WAKES_OPEN_SLACK_MS >= now ? undefined : Math.ceil((view.end + margin) / 1000);
			liveWakes = [];
			const wakesDone = Promise.resolve()
				.then(() => api.getTimelineWakes({ from: wakesFrom, ...(wakesTo !== undefined && { to: wakesTo }) }, signal))
				.then(events => {
					if (gen !== seq) return;
					if (!Array.isArray(events)) throw new Error('Unexpected wakes response.');
					const range = { start: wakesFrom * 1000, end: wakesTo === undefined ? Infinity : wakesTo * 1000 };
					set({ wakes: { range, events: liveWakes.reduce(upsertWake, events) }, wakeRefreshFailed: false });
				})
				.catch(() => {
					if (gen === seq) set({ wakeRefreshFailed: true });
				});

			let activity: ActivityItemDTO[][] | null = null;
			let activityFailed = false;
			await Promise.all([
				Promise.all(pools.map(p => api.getActivity({ pool: p, from, to }, signal))).then(
					a => (activity = a),
					() => {
						activityFailed = true;
					},
				),
				cache.pump(),
			]);
			// A newer load owns the commit; tiles this one brought are in the cache for it.
			if (gen !== seq) {
				await Promise.all([platterDone, markersDone, wakesDone]);
				return;
			}
			const power = cache.status(ids, view);
			const landed: ActivityItemDTO[][] | null = activity;
			const activityByPool: TimelineSlice['activityByPool'] = {};
			pools.forEach((p, i) => {
				activityByPool[p] = (landed?.[i] ?? []).map(toTimelineBar);
			});

			// One commit for the whole page: every panel's bars and the now-marker move
			// together, which is the whole point of batching the fan-out.
			//
			// The clock is read HERE, not taken from the caller. A pan or zoom refires the
			// load off a window change while the render tick still holds its old value,
			// so stamping from the tick froze the marker while these very bars jumped to
			// live data. A failed activity read still advances it, so a transient failure
			// never freezes the marker.
			takeFrame();
			set(state => ({
				stateSeries: { ...state.stateSeries, ...assemble() },
				tileVersion: state.tileVersion + 1,
				activityByPool: landed ? { ...state.activityByPool, ...activityByPool } : state.activityByPool,
				timelineError: power.failed || activityFailed,
				timelineStale: power.held || pools.some(pool => pool in state.activityByPool),
				timelinePending: false,
				dataAsOf: Math.max(state.dataAsOf, Date.now()),
			}));
			await Promise.all([platterDone, markersDone, wakesDone]);
		},

		applyLiveState: (key, at, rawState, tier) => {
			// Nothing loaded for this drive yet: no live tile to extend, and the pending
			// load brings the real history in a moment.
			const drive = loaded?.drives.find(d => d.key === key);
			if (!drive || !cache.applyLive(drive.id, at, rawToTimelineState(rawState, tier))) return;
			takeFrame();
			set(state => ({
				stateSeries: { ...state.stateSeries, ...assemble() },
				tileVersion: state.tileVersion + 1,
				// Evidence up to `at`: the marker steps in the commit that extends the bar.
				dataAsOf: Math.max(state.dataAsOf, at),
			}));
		},
	};
};
