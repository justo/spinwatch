import { UNNAMED_READ } from '../poller/attribution/transport';
// Before/after around one change marker (#428). Pure: the loaders live in
// `load.ts`. See the `src/changes/` row in src/core/server/AGENTS.md.

import {
	type ChangeMarkerScope,
	type ComparisonCause,
	type ComparisonLimit,
	type ComparisonSide,
	type ComparisonSubject,
	hidesActor,
	isTxgWriterSource,
} from '@spinwatch/shared';
import type { TierReading } from '../db/queries/disks';

export type Interval = { from: number; to: number };

export const DAY = 86_400;
export const DEFAULT_WINDOW_SECONDS = 7 * DAY;
export const TOP_CAUSES = 5;
// Markers this close are one change seen twice (every member's HDD Standby stamped in
// one tick, or an operator marking what was also detected), so neither caps the other.
export const SAME_CHANGE_SECONDS = 3600;
const MIN_RATE_SECONDS = 3600;

const KNOWN = new Set(['spinning', 'low_power', 'sleep']);

export type MemberHistory = {
	diskId: number;
	// Sorted, led by the reading in force at the window start (`tierHistory`).
	states: TierReading[];
	// When this drive counts toward the subject: a pool's membership, or always for a drive.
	member: Interval[];
};

export type WakeRecord = {
	at: number;
	pool: string;
	diskIds: number[];
	process: string | null;
	source: string | null;
	status?: string | null;
};

const unnamedRead = (w: WakeRecord) => w.source === 'zfs' && w.process === UNNAMED_READ;

export type WindowPlan = { seconds: number; limitedBy: ComparisonLimit[] };

// Equal windows either side of `at`: the shortest of the requested length, the time
// since the marker, the data before it, and the nearest overlapping change each way.
export function planWindows(input: {
	at: number;
	now: number;
	requested: number;
	earliest: number | null;
	prev: number | null;
	next: number | null;
}): WindowPlan {
	const { at, now, requested, earliest, prev, next } = input;
	const limits: [ComparisonLimit, number][] = [
		['default', requested],
		['now', now - at],
		['data', earliest === null ? 0 : at - earliest],
	];
	if (prev !== null) limits.push(['marker', at - prev]);
	if (next !== null) limits.push(['marker', next - at]);
	const seconds = Math.max(0, Math.min(...limits.map(([, s]) => s)));
	const limitedBy = [...new Set(limits.filter(([, s]) => Math.max(0, s) === seconds).map(([l]) => l))];
	return { seconds, limitedBy };
}

export function scopesOverlap(a: ChangeMarkerScope, b: ChangeMarkerScope): boolean {
	if (a.type === 'system' || b.type === 'system') return true;
	if (a.type === 'drive' && b.type === 'drive' && a.disk_id === b.disk_id) return true;
	return a.pool !== null && a.pool === b.pool;
}

// Whether a marker is about this drive: its own, its pool's, or the whole system's.
export function affectsDrive(scope: ChangeMarkerScope, diskId: number, pool: string | null): boolean {
	if (scope.type === 'drive') return scope.disk_id === diskId;
	return scope.type === 'system' || scope.pool === pool;
}

// The nearest overlapping change on each side, ignoring any within SAME_CHANGE_SECONDS.
export function neighbours(
	at: number,
	scope: ChangeMarkerScope,
	others: { at: number; scope: ChangeMarkerScope }[],
): { prev: number | null; next: number | null } {
	let prev: number | null = null;
	let next: number | null = null;
	for (const o of others) {
		if (Math.abs(o.at - at) <= SAME_CHANGE_SECONDS || !scopesOverlap(scope, o.scope)) continue;
		if (o.at < at && (prev === null || o.at > prev)) prev = o.at;
		if (o.at > at && (next === null || o.at < next)) next = o.at;
	}
	return { prev, next };
}

export function clipIntervals(xs: Interval[], w: Interval): Interval[] {
	const out: Interval[] = [];
	for (const x of [...xs].sort((a, b) => a.from - b.from)) {
		const from = Math.max(x.from, w.from);
		const to = Math.min(x.to, w.to);
		if (to <= from) continue;
		const last = out[out.length - 1];
		if (last && from <= last.to) last.to = Math.max(last.to, to);
		else out.push({ from, to });
	}
	return out;
}

const within = (xs: Interval[], t: number) => xs.some(x => t >= x.from && t <= x.to);

type SideCounts = ComparisonSide & {
	causes: Map<string, { process: string; source: string; n: number }>;
	hiding: WakeRecord[];
};

// One window of one subject. Asleep only while every counted member reads sleep;
// a member with no readable state makes that stretch unknown, and time outside
// `covered` is neither asleep nor awake.
export function sideStats(window: Interval, covered: Interval[], members: MemberHistory[], wakes: WakeRecord[]) {
	const cov = clipIntervals(covered, window);
	const cuts = new Set<number>([window.from, window.to]);
	for (const c of cov) cuts.add(c.from).add(c.to);
	for (const m of members) {
		for (const s of m.states) if (s.at > window.from && s.at < window.to) cuts.add(s.at);
		for (const i of m.member) for (const t of [i.from, i.to]) if (t > window.from && t < window.to) cuts.add(t);
	}
	const points = [...cuts].sort((a, b) => a - b);
	const idx = members.map(() => 0);
	let ci = 0;
	let coveredSeconds = 0;
	let known = 0;
	let asleep = 0;
	for (let p = 0; p + 1 < points.length; p++) {
		const a = points[p]!;
		const len = points[p + 1]! - a;
		while (ci < cov.length && cov[ci]!.to <= a) ci++;
		if (!(ci < cov.length && cov[ci]!.from <= a)) continue;
		let active = 0;
		let readable = true;
		let sleeping = true;
		members.forEach((m, i) => {
			if (!m.member.some(x => a >= x.from && a < x.to)) return;
			active++;
			while (idx[i]! + 1 < m.states.length && m.states[idx[i]! + 1]!.at <= a) idx[i]!++;
			const reading = m.states[idx[i]!];
			const tier = reading && reading.at <= a ? reading.tier : null;
			if (tier === null || !KNOWN.has(tier)) readable = false;
			else if (tier !== 'sleep') sleeping = false;
		});
		if (active === 0) continue;
		coveredSeconds += len;
		if (!readable) continue;
		known += len;
		if (sleeping) asleep += len;
	}

	const side: SideCounts = {
		from: window.from,
		to: window.to,
		covered_seconds: coveredSeconds,
		known_seconds: known,
		asleep_share: known > 0 ? asleep / known : null,
		wakes: 0,
		wakes_per_day: null,
		unattributed: 0,
		causes: new Map(),
		hiding: [],
	};
	for (const w of wakes) {
		if (w.at < window.from || w.at >= window.to || !within(cov, w.at)) continue;
		side.wakes++;
		if (unnamedRead(w) || w.status === 'unavailable' || w.source === 'txg' || isTxgWriterSource(w.source))
			side.hiding.push(w);
		if (w.process === null || w.source === null) {
			side.unattributed++;
			continue;
		}
		const source = w.source;
		const key = `${source}\u0000${w.process}`;
		const c = side.causes.get(key) ?? { process: w.process, source, n: 0 };
		c.n++;
		side.causes.set(key, c);
	}
	side.wakes_per_day = coveredSeconds >= MIN_RATE_SECONDS ? side.wakes / (coveredSeconds / DAY) : null;
	return side;
}

// A zero is no count where that side could have hidden the cause: a writer behind generic flushes is not
// new, and an unavailable wake (capture down, or recorded before eBPF and purged) could have been any cause.
export function topCauses(before: SideCounts, after: SideCounts, n = TOP_CAUSES): ComparisonCause[] {
	const all = new Map<string, ComparisonCause>();
	for (const [side, counts] of [
		['before', before.causes],
		['after', after.causes],
	] as const) {
		for (const [key, c] of counts) {
			const row = all.get(key) ?? { process: c.process, source: c.source, before: 0, after: 0 };
			row[side] = c.n;
			all.set(key, row);
		}
	}
	const total = (c: ComparisonCause) => (c.before ?? 0) + (c.after ?? 0);
	const unknown = (side: SideCounts, c: ComparisonCause, n: number | null) =>
		n === 0 && side.hiding.some(w => hidesActor(w, c.source) || (c.source === 'disk_read' && unnamedRead(w)));
	return [...all.values()]
		.sort((a, b) => total(b) - total(a) || a.process.localeCompare(b.process))
		.slice(0, n)
		.map(c => ({
			...c,
			before: unknown(before, c, c.before) ? null : c.before,
			after: unknown(after, c, c.after) ? null : c.after,
		}));
}

export function compareSubject(input: {
	subject: Pick<ComparisonSubject, 'kind' | 'pool' | 'disk_id' | 'name'>;
	at: number;
	seconds: number;
	covered: Interval[];
	members: MemberHistory[];
	wakes: WakeRecord[];
}): ComparisonSubject {
	const { subject, at, seconds, covered, members } = input;
	const wakes = input.wakes.filter(w =>
		subject.kind === 'pool' ? w.pool === subject.pool : w.diskIds.includes(subject.disk_id!),
	);
	const before = sideStats({ from: at - seconds, to: at }, covered, members, wakes);
	const after = sideStats({ from: at, to: at + seconds }, covered, members, wakes);
	const causes = topCauses(before, after);
	const strip = ({ causes: _, hiding: __, ...s }: SideCounts): ComparisonSide => s;
	return { ...subject, before: strip(before), after: strip(after), causes };
}
