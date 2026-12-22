import { describe, expect, test } from 'bun:test';
import {
	affectsDrive,
	clipIntervals,
	compareSubject,
	DAY,
	type MemberHistory,
	neighbours,
	planWindows,
	SAME_CHANGE_SECONDS,
	sideStats,
	type WakeRecord,
} from './comparison';

const H = 3600;
const T = 1_700_000_000;
const ALWAYS = [{ from: 0, to: Number.MAX_SAFE_INTEGER }];

const drive = (states: [number, string][], member = ALWAYS): MemberHistory => ({
	diskId: 1,
	states: states.map(([at, tier]) => ({ at, tier })),
	member,
});
const wake = (at: number, process: string | null = 'smartctl', diskIds = [1]): WakeRecord => ({
	at,
	pool: 'tank',
	diskIds,
	process,
	source: process ? 'disk_read' : null,
});

describe('planWindows', () => {
	const base = { at: T, now: T + 30 * DAY, requested: 7 * DAY, earliest: T - 30 * DAY, prev: null, next: null };

	test('takes the requested length when everything allows it', () => {
		expect(planWindows(base)).toEqual({ seconds: 7 * DAY, limitedBy: ['default'] });
	});

	test('a marker under a day old gets equal windows of the time since', () => {
		expect(planWindows({ ...base, now: T + 5 * H })).toEqual({ seconds: 5 * H, limitedBy: ['now'] });
	});

	test('a marker near the retention edge is capped by the data before it', () => {
		expect(planWindows({ ...base, earliest: T - 2 * DAY })).toEqual({ seconds: 2 * DAY, limitedBy: ['data'] });
	});

	test('no data at all leaves nothing to compare', () => {
		expect(planWindows({ ...base, earliest: null }).seconds).toBe(0);
	});

	test('a neighbouring change caps either side', () => {
		expect(planWindows({ ...base, prev: T - 3 * DAY }).seconds).toBe(3 * DAY);
		expect(planWindows({ ...base, next: T + DAY })).toEqual({ seconds: DAY, limitedBy: ['marker'] });
	});

	test('a marker in the future compares nothing', () => {
		expect(planWindows({ ...base, now: T - 10 }).seconds).toBe(0);
	});
});

describe('neighbours', () => {
	const pool = (p: string, at: number) => ({ at, scope: { type: 'pool' as const, pool: p } });

	test('ignores changes on another pool', () => {
		expect(neighbours(T, { type: 'pool', pool: 'tank' }, [pool('backup', T - DAY)])).toEqual({
			prev: null,
			next: null,
		});
	});

	test('a system change overlaps every pool', () => {
		const sys = { at: T + DAY, scope: { type: 'system' as const } };
		expect(neighbours(T, { type: 'pool', pool: 'tank' }, [sys]).next).toBe(T + DAY);
	});

	test('a drive change overlaps its own pool', () => {
		const d = { at: T - DAY, scope: { type: 'drive' as const, disk_id: 4, pool: 'tank' } };
		expect(neighbours(T, { type: 'pool', pool: 'tank' }, [d]).prev).toBe(T - DAY);
	});

	test('picks the nearest each way and treats a change within the hour as the same one', () => {
		const others = [
			pool('tank', T - 3 * DAY),
			pool('tank', T - DAY),
			pool('tank', T + SAME_CHANGE_SECONDS),
			pool('tank', T + 2 * DAY),
		];
		expect(neighbours(T, { type: 'pool', pool: 'tank' }, others)).toEqual({ prev: T - DAY, next: T + 2 * DAY });
	});
});

describe('clipIntervals', () => {
	test('clips, sorts and merges overlaps', () => {
		expect(
			clipIntervals(
				[
					{ from: 50, to: 80 },
					{ from: 0, to: 20 },
					{ from: 70, to: 120 },
				],
				{ from: 10, to: 100 },
			),
		).toEqual([
			{ from: 10, to: 20 },
			{ from: 50, to: 100 },
		]);
	});
});

describe('sideStats', () => {
	const w = { from: T, to: T + DAY };

	test('time asleep over time observed', () => {
		const s = sideStats(
			w,
			[w],
			[
				drive([
					[T - H, 'spinning'],
					[T + 6 * H, 'sleep'],
				]),
			],
			[],
		);
		expect(s.covered_seconds).toBe(DAY);
		expect(s.asleep_share).toBeCloseTo(0.75);
	});

	test('a coverage gap is excluded, not counted as awake', () => {
		// Spinning carried through a 12h gap would read 25% asleep; excluded, it is 50%.
		const covered = [
			{ from: T, to: T + 6 * H },
			{ from: T + 18 * H, to: T + DAY },
		];
		const s = sideStats(
			w,
			covered,
			[
				drive([
					[T, 'spinning'],
					[T + 18 * H, 'sleep'],
				]),
			],
			[],
		);
		expect(s.covered_seconds).toBe(12 * H);
		expect(s.asleep_share).toBe(0.5);
	});

	test('a wake inside a gap is not counted, and the rate is per covered day', () => {
		const covered = [{ from: T, to: T + 12 * H }];
		const s = sideStats(w, covered, [drive([[T, 'spinning']])], [wake(T + H), wake(T + 2 * H), wake(T + 20 * H)]);
		expect(s.wakes).toBe(2);
		expect(s.wakes_per_day).toBe(4);
	});

	test('unreadable time leaves the denominator', () => {
		const s = sideStats(
			w,
			[w],
			[
				drive([
					[T, 'unreadable'],
					[T + 12 * H, 'sleep'],
				]),
			],
			[],
		);
		expect(s.known_seconds).toBe(12 * H);
		expect(s.asleep_share).toBe(1);
	});

	test('no reading before the window is unknown, not awake', () => {
		const s = sideStats(w, [w], [drive([[T + 12 * H, 'sleep']])], []);
		expect(s.known_seconds).toBe(12 * H);
		expect(s.asleep_share).toBe(1);
	});

	test('a pool sleeps only while every member does', () => {
		const a = drive([
			[T, 'sleep'],
			[T + 12 * H, 'spinning'],
		]);
		const b = {
			...drive([
				[T, 'spinning'],
				[T + 6 * H, 'sleep'],
			]),
			diskId: 2,
		};
		expect(sideStats(w, [w], [a, b], []).asleep_share).toBe(0.25);
	});

	test('a member counts only while it belongs to the pool', () => {
		const a = drive([[T, 'sleep']]);
		const b = { ...drive([[T, 'spinning']], [{ from: T + 12 * H, to: T + 2 * DAY }]), diskId: 2 };
		expect(sideStats(w, [w], [a, b], []).asleep_share).toBe(0.5);
	});

	test('under an hour observed gives no rate', () => {
		const s = sideStats(w, [{ from: T, to: T + 30 * 60 }], [drive([[T, 'spinning']])], [wake(T + 60)]);
		expect(s.wakes).toBe(1);
		expect(s.wakes_per_day).toBeNull();
	});
});

describe('compareSubject', () => {
	test('a seeded improvement: before mostly awake with frequent wakes, after mostly asleep', () => {
		const at = T + 7 * DAY;
		const states: [number, string][] = [];
		const wakes: WakeRecord[] = [];
		for (let d = 0; d < 7; d++) {
			const day = T + d * DAY;
			// Before: 12 wakes a day, each followed by 90 min awake.
			for (let k = 0; k < 12; k++) {
				states.push([day + k * 2 * H, 'spinning'], [day + k * 2 * H + 1.5 * H, 'sleep']);
				wakes.push(wake(day + k * 2 * H, 'middlewared'));
			}
		}
		for (let d = 0; d < 7; d++) {
			const day = at + d * DAY;
			// After: 3 wakes a day, 30 min awake each.
			for (let k = 0; k < 3; k++) {
				states.push([day + k * 8 * H, 'spinning'], [day + k * 8 * H + 0.5 * H, 'sleep']);
				wakes.push(wake(day + k * 8 * H, 'rclone'));
			}
		}
		const covered = [{ from: T, to: at + 7 * DAY }];
		const r = compareSubject({
			subject: { kind: 'drive', pool: 'tank', disk_id: 1, name: 'tank-1' },
			at,
			seconds: 7 * DAY,
			covered,
			members: [drive(states)],
			wakes,
		});
		expect(r.before.asleep_share).toBeCloseTo(0.25);
		expect(r.after.asleep_share).toBeCloseTo(1 - 1.5 / 24);
		expect(r.before.wakes_per_day).toBe(12);
		expect(r.after.wakes_per_day).toBe(3);
		expect(r.causes).toEqual([
			{ process: 'middlewared', source: 'disk_read', before: 84, after: 0 },
			{ process: 'rclone', source: 'disk_read', before: 0, after: 21 },
		]);
	});

	test('a pool subject counts wakes of the pool, a drive subject wakes it joined', () => {
		const wakes = [wake(T + H, 'a', [1]), wake(T + 2 * H, 'b', [2]), wake(T + 3 * H, null, [1, 2])];
		const base = { at: T + DAY, seconds: DAY, covered: [{ from: T, to: T + 2 * DAY }], wakes };
		const pool = compareSubject({
			...base,
			subject: { kind: 'pool', pool: 'tank', disk_id: null, name: 'tank' },
			members: [drive([[T, 'spinning']])],
		});
		const d2 = compareSubject({
			...base,
			subject: { kind: 'drive', pool: 'tank', disk_id: 2, name: 'tank-2' },
			members: [{ ...drive([[T, 'spinning']]), diskId: 2 }],
		});
		expect(pool.before.wakes).toBe(3);
		expect(pool.before.unattributed).toBe(1);
		expect(d2.before.wakes).toBe(2);
		expect(d2.causes.map(c => c.process)).toEqual(['b']);
	});
});

describe('affectsDrive', () => {
	test('a drive marker is about that drive alone; a pool or system marker about every member', () => {
		const drive = { type: 'drive' as const, disk_id: 1, pool: 'tank' };
		expect(affectsDrive(drive, 1, 'tank')).toBe(true);
		expect(affectsDrive(drive, 2, 'tank')).toBe(false);
		expect(affectsDrive({ type: 'pool', pool: 'tank' }, 2, 'tank')).toBe(true);
		expect(affectsDrive({ type: 'pool', pool: 'tank' }, 3, 'backup')).toBe(false);
		expect(affectsDrive({ type: 'system' }, 3, null)).toBe(true);
	});
});

test('an unknown issuer can hide a reader when comparing wakes', () => {
	const result = compareSubject({
		subject: { kind: 'pool', pool: 'tank', disk_id: null, name: 'tank' },
		at: T,
		seconds: DAY,
		covered: ALWAYS,
		members: [drive([[T - DAY, 'spinning']])],
		wakes: [{ ...wake(T - H, 'Disk read (unknown process)'), source: 'zfs' }, wake(T + H, 'reader')],
	});
	expect(result.causes).toContainEqual({ process: 'reader', source: 'disk_read', before: null, after: 1 });
});
