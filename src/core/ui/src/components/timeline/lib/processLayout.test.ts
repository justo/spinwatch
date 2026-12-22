import { describe, it, expect } from 'vitest';
import type { TimelineCauseEvent, TimelineProcessEvent } from '@spinwatch/shared';
import { makeScale } from './timeWindow';
import {
	layoutProcessBars,
	processLaneCount,
	summarizeCluster,
	processLabel,
	MAX_PROCESS_LANES,
	MIN_BAR_PX,
} from './processLayout';

const win = { start: 0, end: 1000 };
const scale = makeScale(win, 1000); // 1 time unit = 1px, so pixels read as times

const ev = (id: number, startedAt: number, endedAt: number, over: Partial<TimelineProcessEvent> = {}) =>
	({
		id,
		pool: 'tank',
		process: 'rsync',
		rawProcess: null,
		knownCause: null,
		identityId: null,
		containerName: null,
		containerImage: null,
		composeProject: null,
		composeService: null,
		dataset: null,
		startedAt,
		endedAt,
		activeSeconds: 0,
		readCount: 10,
		writeCount: 2,
		open: false,
		...over,
	}) satisfies TimelineProcessEvent;

const txg = (id: number, at: number): TimelineCauseEvent => ({
	kind: 'cause',
	id,
	pool: 'tank',
	source: 'txg',
	name: 'ZFS txg sync',
	detail: null,
	confidence: 'high',
	startedAt: at,
	endedAt: at,
	open: false,
	wokeDisk: true,
});

describe('layoutProcessBars', () => {
	// Kept apart, the dot would paint over the session and hide it.
	it('clusters a process-less cause with a session it would overlap', () => {
		const { bars, laneCount } = layoutProcessBars([ev(1, 100, 200), txg(1, 202)], win, scale, 1000);
		expect(bars).toHaveLength(1);
		expect(bars[0]!.items).toHaveLength(2);
		expect(laneCount).toBe(1);
	});

	it('leaves well-separated sessions as one bar each', () => {
		const { bars, groupedCount } = layoutProcessBars([ev(1, 0, 100), ev(2, 400, 500)], win, scale, 1000);
		expect(bars).toHaveLength(2);
		expect(groupedCount).toBe(0);
		expect(bars.every(b => b.items.length === 1)).toBe(true);
	});

	it('starts a minimum-width mark at the timestamp of an instant', () => {
		const [bar] = layoutProcessBars([ev(1, 500, 500)], win, scale, 1000).bars;
		expect(bar.w).toBe(MIN_BAR_PX);
		expect(bar.x).toBeCloseTo(500, 6);
	});

	it('keeps the same left edge as a 53-second session grows or zooms past the minimum width', () => {
		const window = { start: 0, end: 2_730_000 };
		const at = 1_175_000;
		for (const width of [388, 600, 1200]) {
			const zoom = makeScale(window, width);
			for (const end of [at + 53_000, at + 57_000]) {
				const now = at + 60_000;
				const { bars } = layoutProcessBars([ev(1, at, end, { open: true }), txg(2, at)], window, zoom, now);
				expect(bars).toHaveLength(2);
				expect(bars[0].x).toBeCloseTo(zoom.xOf(at), 6);
				expect(bars[1].x).toBeCloseTo(zoom.xOf(at), 6);
				expect(bars[0].w).toBeCloseTo(Math.max(10, zoom.xOf(end) - zoom.xOf(at)), 6);
			}
		}
	});

	it('anchors short wake marks inside a cluster to their own start', () => {
		const [bar] = layoutProcessBars([ev(1, 100, 101), ev(2, 105, 106, { wokeDisk: true })], win, scale, 1000).bars;
		expect(bar).toMatchObject({ x: 100, w: 15, wakeMarks: [{ x: 105, w: 10 }] });
	});

	it('merges pixel-adjacent sessions into one cluster', () => {
		const events = [ev(1, 500, 501), ev(2, 504, 505), ev(3, 508, 509)];
		const { bars, groupedCount } = layoutProcessBars(events, win, scale, 1000);
		expect(bars).toHaveLength(1);
		expect(bars[0].items.map(i => i.id)).toEqual([1, 2, 3]);
		expect(groupedCount).toBe(3);
		// The cluster's time extent spans the whole run it stands in for.
		expect(bars[0].startedAt).toBe(500);
		expect(bars[0].endedAt).toBe(509);
	});

	it('marks only the wakers of a mixed cluster, where they painted', () => {
		const { bars } = layoutProcessBars([ev(1, 100, 200), ev(2, 201, 300, { wokeDisk: true })], win, scale, 1000);
		expect(bars[0]!.woke).toBe(true);
		expect(bars[0]!.wakeMarks).toEqual([{ x: 201, w: 99 }]);
	});

	it('leaves a cluster of nothing but wakes unmarked, its fill says it all', () => {
		const { bars } = layoutProcessBars([txg(1, 100), txg(2, 105)], win, scale, 1000);
		expect(bars[0]!.items).toHaveLength(2);
		expect(bars[0]!.wakeMarks).toEqual([]);
	});

	it('sorts a waker first in the summary', () => {
		const s = summarizeCluster([
			ev(1, 0, 1, { process: 'zsh' }),
			ev(2, 2, 3, { process: 'zsh' }),
			ev(3, 4, 5, { process: 'sshd', wokeDisk: true }),
		]);
		expect(s.processes.map(p => [p.name, p.woke])).toEqual([
			['sshd', true],
			['zsh', false],
		]);
	});

	it('ends a cluster at its last I/O while a member session is open', () => {
		const [bar] = layoutProcessBars([ev(1, 500, 501), ev(2, 504, 520, { open: true })], win, scale, 1000).bars;
		expect(bar).toMatchObject({ x: 500, w: 20, endedAt: 520, open: true });
	});

	it('never exceeds the lane budget, however deep the concurrency', () => {
		const swarm = Array.from({ length: 80 }, (_, i) => ev(i, i, 900));
		const { bars, laneCount } = layoutProcessBars(swarm, win, scale, 1000);
		expect(laneCount).toBe(MAX_PROCESS_LANES);
		expect(Math.max(...bars.map(b => b.lane))).toBeLessThan(MAX_PROCESS_LANES);
	});

	it('bounds the painted bar count by width, not by event count', () => {
		// 900 sessions strewn across a 1000px track: at one bar each this is the
		// smear the clustering exists to prevent.
		const many = Array.from({ length: 900 }, (_, i) => ev(i, i, i + 1));
		const { bars } = layoutProcessBars(many, win, scale, 1000);
		const perLaneCeiling = Math.ceil(1000 / MIN_BAR_PX) + 1;
		expect(bars.length).toBeLessThanOrEqual(perLaneCeiling * MAX_PROCESS_LANES);
		expect(bars.length).toBeLessThan(many.length / 4);
		// Nothing is dropped — every session is accounted for by some bar.
		expect(bars.reduce((n, b) => n + b.items.length, 0)).toBe(900);
	});

	it('drops sessions the window cannot show', () => {
		// Without the filter these clamp onto x=0 / x=width and paint phantom bars.
		const { bars } = layoutProcessBars([ev(1, -900, -800), ev(2, 4000, 5000), ev(3, 400, 500)], win, scale, 1000);
		expect(bars).toHaveLength(1);
		expect(bars[0].items[0].id).toBe(3);
	});
});

describe('processLaneCount', () => {
	it('reports the packed depth up to the budget', () => {
		expect(processLaneCount([ev(1, 0, 100), ev(2, 200, 300)], 1000)).toBe(1);
		expect(processLaneCount([ev(1, 0, 100), ev(2, 50, 150)], 1000)).toBe(2);
		expect(
			processLaneCount(
				Array.from({ length: 40 }, (_, i) => ev(i, 0, 900)),
				1000,
			),
		).toBe(MAX_PROCESS_LANES);
	});
});

describe('summarizeCluster', () => {
	it('ranks processes by frequency and totals the IO', () => {
		const s = summarizeCluster([
			ev(1, 0, 1, { process: 'smbd' }),
			ev(2, 2, 3, { process: 'restic' }),
			ev(3, 4, 5, { process: 'smbd' }),
		]);
		expect(s.count).toBe(3);
		expect(s.processes).toMatchObject([
			{ name: 'smbd', rawName: null, count: 2, woke: false },
			{ name: 'restic', rawName: null, count: 1, woke: false },
		]);
		expect(s.reads).toBe(30);
		expect(s.writes).toBe(6);
	});

	it('carries the captured comm when the group agrees on it', () => {
		const s = summarizeCluster([
			ev(1, 0, 1, { process: 'middlewared', rawProcess: 'asyncio_loop' }),
			ev(2, 2, 3, { process: 'middlewared', rawProcess: 'asyncio_loop' }),
		]);
		expect(s.processes).toMatchObject([{ name: 'middlewared', rawName: 'asyncio_loop', count: 2, woke: false }]);
	});

	it('keeps a cause apart from a process of the same name', () => {
		const s = summarizeCluster([ev(1, 0, 4), { ...txg(2, 5), source: 'journal', name: 'rsync' }]);
		expect(s.processes.map(p => p.items.map(i => i.id))).toEqual([[2], [1]]);
	});

	it('drops the comm when identities sharing a display name disagree', () => {
		// An enriched `middlewared` beside one that reported that comm directly —
		// claiming either raw name for the group would be a lie.
		const s = summarizeCluster([
			ev(1, 0, 1, { process: 'middlewared', rawProcess: 'asyncio_loop' }),
			ev(2, 2, 3, { process: 'middlewared', rawProcess: null }),
		]);
		expect(s.processes).toMatchObject([{ name: 'middlewared', rawName: null, count: 2, woke: false }]);
	});
});

describe('processLabel', () => {
	it('appends the captured comm when it differs', () => {
		expect(processLabel('middlewared', 'asyncio_loop')).toBe('middlewared (asyncio_loop)');
	});

	it('stays bare when there is nothing to add', () => {
		expect(processLabel('smbd', null)).toBe('smbd');
		expect(processLabel('smbd', undefined)).toBe('smbd');
		// "smbd (smbd)" helps nobody.
		expect(processLabel('smbd', 'smbd')).toBe('smbd');
	});
});
