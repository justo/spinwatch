import { fileWrites, isCauseBar, isMaintenanceBar, isProcessBar } from '@spinwatch/shared';
import type { TimelineBar, TimelineMaintenanceEvent } from '@spinwatch/shared';
import { packLanes } from './lanes';
import type { TimeScale, TimeWindow } from './timeWindow';

// Lane budget for the process track. Five rows is the most that stays scannable
// (and keeps the track ~73px tall); beyond that, concurrency is better read off the
// ACTIVITY sparkline, which is intensity-normalized and has no such ceiling.
export const MAX_PROCESS_LANES = 5;

// The smallest bar we will paint. A sub-second session at a 30d zoom is 0.001px
// wide, so every bar is inflated to at least this — otherwise it is invisible and
// unhoverable. It doubles as the minimum pointer target.
export const MIN_BAR_PX = 13;

// Two bars whose painted extents come within this many pixels of each other are
// indistinguishable, so they merge into one cluster. This is what bounds the bar
// count by paint width instead of data density: a lane can hold at most
// width / (MIN_BAR_PX + CLUSTER_GAP_PX) bars, whatever the event count.
export const CLUSTER_GAP_PX = 2;

// One painted bar: either a single session (`items.length === 1`) or a cluster of
// sessions too close together to draw apart. Carries its own pixel extent so the
// track is a pure map over this — no geometry decisions left in the component.
export interface ProcessBar {
	key: string;
	lane: number;
	/** Painted left edge / width in track pixels. */
	x: number;
	w: number;
	/** Time extent of the union. `endedAt: null` = at least one session is open. */
	startedAt: number;
	endedAt: number | null;
	items: TimelineBar[];
	open: boolean;
	/** At least one session here is what spun the pool up (`wokeDisk`). */
	woke: boolean;
	/** In a cluster that is not all wakes, the painted extents of the ones that are. */
	wakeMarks: { x: number; w: number }[];
}

export interface ProcessLayout {
	bars: ProcessBar[];
	laneCount: number;
	/** Sessions folded into multi-session clusters. 0 = every bar is one session. */
	groupedCount: number;
}

export interface ProcessLayoutOpts {
	maxLanes?: number;
	minBarPx?: number;
	gapPx?: number;
}

// How many lanes this data set will occupy, without needing a scale. The track
// registry sizes the row from data alone (it has no width at that point), so this
// is the height input; the cap means the answer is bounded regardless of density.
// Maintenance is pinned above the process lanes rather than competing for them
// (#210). A six-hour scrub would otherwise hold one of five lanes for the whole
// window — a fifth of the budget gone during exactly the period the process
// detail matters most. Pinning also reads better: the system-level operation
// sits above the per-process noise it is causing.
const MAX_MAINTENANCE_LANES = 2;

type Group = { bars: TimelineBar[]; maxLanes: number };

function splitBars(events: TimelineBar[], maxLanes: number): Group[] {
	const maintenance: TimelineBar[] = [];
	const processes: TimelineBar[] = [];
	for (const e of events) {
		if (isMaintenanceBar(e)) maintenance.push(e);
		else processes.push(e);
	}
	return [
		{ bars: maintenance, maxLanes: MAX_MAINTENANCE_LANES },
		{ bars: processes, maxLanes },
	];
}

// Groups stack in order. An empty one is skipped rather than billed the lane
// packLanes floors at, and the floor is applied once to the total.
function packGroups(events: TimelineBar[], now: number, maxLanes: number) {
	let offset = 0;
	const placed: { item: TimelineBar; lane: number }[] = [];
	for (const g of splitBars(events, maxLanes)) {
		if (g.bars.length === 0) continue;
		const pack = packLanes(g.bars, now, g.maxLanes);
		for (const p of pack.placed) placed.push({ item: p.item, lane: p.lane + offset });
		offset += pack.laneCount;
	}
	return { placed, laneCount: Math.max(1, offset) };
}

export function processLaneCount(events: TimelineBar[], now: number, maxLanes = MAX_PROCESS_LANES): number {
	return packGroups(events, now, maxLanes).laneCount;
}

// Lane-pack the sessions the window can actually show, then collapse each lane's
// pixel-adjacent runs into clusters. Pure over [events, window, scale] so the whole
// density policy is unit-testable without a DOM, and so the component can memoize
// it — the returned bar count is bounded by paint width, not by event count.
export function layoutProcessBars(
	events: TimelineBar[],
	window: TimeWindow,
	scale: TimeScale,
	now: number,
	{ maxLanes = MAX_PROCESS_LANES, minBarPx = MIN_BAR_PX, gapPx = CLUSTER_GAP_PX }: ProcessLayoutOpts = {},
): ProcessLayout {
	// Only what overlaps the window. `scale.xOf` clamps to [0, width], so an
	// off-window session would otherwise paint a phantom bar pinned to an edge.
	const visible = events.filter(e => (e.endedAt ?? now) > window.start && e.startedAt < window.end);
	const { placed, laneCount } = packGroups(visible, now, maxLanes);

	// `placed` is ordered by startedAt and xOf is monotonic, so each lane's items
	// arrive in left-to-right paint order — one forward sweep per lane suffices.
	const open: (ProcessBar | null)[] = new Array(laneCount).fill(null);
	const bars: ProcessBar[] = [];
	let groupedCount = 0;

	const flush = (lane: number) => {
		const bar = open[lane];
		if (!bar) return;
		if (bar.items.length > 1) {
			groupedCount += bar.items.length;
			const woken = bar.items.filter(i => i.wokeDisk);
			if (woken.length > 0 && woken.length < bar.items.length)
				bar.wakeMarks = woken.map(i => extentOf(i, scale, now, minBarPx));
		}
		bars.push(bar);
		open[lane] = null;
	};

	for (const { item, lane } of placed) {
		const next = barFor(item, lane, scale, now, minBarPx);
		const cur = open[lane];
		if (cur && next.x <= cur.x + cur.w + gapPx) {
			const right = Math.max(cur.x + cur.w, next.x + next.w);
			cur.x = Math.min(cur.x, next.x);
			cur.w = right - cur.x;
			cur.startedAt = Math.min(cur.startedAt, item.startedAt);
			// A cluster holding any open session has no end.
			cur.endedAt = cur.endedAt === null || item.endedAt === null ? null : Math.max(cur.endedAt, item.endedAt);
			cur.open = cur.open || item.open;
			cur.woke = cur.woke || !!item.wokeDisk;
			cur.items.push(item);
		} else {
			flush(lane);
			open[lane] = next;
		}
	}
	for (let lane = 0; lane < laneCount; lane++) flush(lane);

	return { bars, laneCount, groupedCount };
}

// A single session's painted extent. Sessions too short to draw as a bar become a
// round dot of diameter `minBarPx`, centered on the timestamp so the mark still
// sits where the event happened.
// maintenance_spans and io_sessions are separate tables with separate
// autoincrement counters, so `id` is only unique within one of them — and both
// feed this one track. Without the prefix a span and a session that happen to
// share an id hand React one key for two bars on the same track.
function barKey(item: TimelineBar): string {
	if (isMaintenanceBar(item)) return `m${item.id}`;
	return isCauseBar(item) || item.fromWake ? `w${item.id}` : `b${item.id}`;
}

export function extentOf(item: TimelineBar, scale: TimeScale, now: number, minBarPx: number): { x: number; w: number } {
	const x0 = scale.xOf(item.startedAt);
	const raw = scale.xOf(item.endedAt ?? now) - x0;
	// A process dot marks its first activity. Centering it on the whole
	// session would make its start drift later as more calls arrive.
	if (raw < minBarPx && isProcessBar(item)) return { x: x0 - minBarPx / 2, w: minBarPx };
	return { x: raw < minBarPx ? x0 - (minBarPx - raw) / 2 : x0, w: Math.max(minBarPx, raw) };
}

function barFor(item: TimelineBar, lane: number, scale: TimeScale, now: number, minBarPx: number): ProcessBar {
	return {
		key: barKey(item),
		lane,
		...extentOf(item, scale, now, minBarPx),
		startedAt: item.startedAt,
		endedAt: item.endedAt,
		items: [item],
		open: item.open,
		woke: !!item.wokeDisk,
		wakeMarks: [],
	};
}

export interface ClusterSummary {
	count: number;
	/** Distinct process names, wakers first, then busiest. */
	processes: { name: string; rawName: string | null; count: number; woke: boolean }[];
	reads: number;
	writes: number;
}

// Roll a cluster up for its tooltip: what ran, how often, and the IO totals. The
// list is capped by the caller — this returns all of it, sorted. Maintenance is
// pinned to its own lanes, but is filtered defensively all the same.
export function summarizeCluster(bars: TimelineBar[]): ClusterSummary {
	const items = bars.filter(b => !isMaintenanceBar(b)) as Exclude<TimelineBar, TimelineMaintenanceEvent>[];
	const byName = new Map<string, { count: number; rawName: string | null; woke: boolean }>();
	let reads = 0;
	let writes = 0;
	for (const it of items) {
		const name = isCauseBar(it) ? it.name : it.process;
		const rawName = isProcessBar(it) ? it.rawProcess : null;
		const entry = byName.get(name);
		if (entry) {
			entry.count++;
			// Two identities can share a display name while differing underneath
			// (an enriched `middlewared` beside a literal one). Only claim a raw
			// name when the whole group agrees on it.
			if (entry.rawName !== rawName) entry.rawName = null;
			entry.woke ||= !!it.wokeDisk;
		} else {
			byName.set(name, { count: 1, rawName, woke: !!it.wokeDisk });
		}
		if (isProcessBar(it)) {
			reads += it.readCount;
			writes += fileWrites(it);
		}
	}
	return {
		count: items.length,
		processes: [...byName.entries()]
			.map(([name, v]) => ({ name, rawName: v.rawName, count: v.count, woke: v.woke }))
			.sort((a, b) => Number(b.woke) - Number(a.woke) || b.count - a.count || a.name.localeCompare(b.name)),
		reads,
		writes,
	};
}

// processLabel renders an identity for display: the name the user should read,
// with the captured comm in parentheses when the knowledge base renamed it.
// `asyncio_loop` is what `ps` shows on the host, so hiding it entirely would
// make the timeline and the shell disagree with no way to reconcile them.
export function processLabel(name: string, rawName: string | null | undefined): string {
	return rawName && rawName !== name ? `${name} (${rawName})` : name;
}
