import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake } from '../db';
import { recordMaintenance, closeDanglingMaintenance, queryMaintenanceSpans } from './maintenance';
import { zfsAttributionLabel } from './attribution/causes/zfs';

const T = 1_700_000_000;
const open = (db: ReturnType<typeof openMemoryDb>) =>
	db.prepare('SELECT pool, kind, started_at, ended_at, last_seen_at FROM maintenance_spans ORDER BY id').all() as {
		pool: string;
		kind: string;
		started_at: number;
		ended_at: number | null;
		last_seen_at: number;
	}[];

describe('recordMaintenance', () => {
	test('opens a span the first time a kind is seen', () => {
		const db = openMemoryDb();
		expect(recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]))).toEqual({ opened: 1, closed: 0 });
		expect(open(db)).toEqual([{ pool: 'pool2', kind: 'scrub', started_at: T, ended_at: null, last_seen_at: T }]);
	});

	// The probe reports point samples; a six-hour scrub produces hundreds. They
	// must collapse into one bar, not hundreds of one-tick bars.
	test('extends one span across consecutive ticks', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 30]]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 60]]]));
		const rows = open(db);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ started_at: T, ended_at: null, last_seen_at: T + 60 });
	});

	// Closed at last_seen_at, not at the tick that noticed the absence: the run
	// finished somewhere between, and the last sighting is the only defensible
	// end. Closing at "now" would inflate every span by a poll interval.
	test('closes a span at the last time it was actually seen', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 30]]]));
		expect(recordMaintenance(db, 'pool2', new Map())).toEqual({ opened: 0, closed: 1 });
		expect(open(db)[0]).toMatchObject({ started_at: T, ended_at: T + 30 });
	});

	test('a pool whose status could not be read keeps its span open', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		expect(recordMaintenance(db, 'pool2', new Map(), { keepOpen: true })).toEqual({ opened: 0, closed: 0 });
		expect(open(db)[0]).toMatchObject({ ended_at: null, last_seen_at: T });
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 90]]]));
		expect(open(db)).toHaveLength(1);
		expect(open(db)[0]).toMatchObject({ started_at: T, ended_at: null, last_seen_at: T + 90 });
	});

	test('tracks concurrent kinds independently', () => {
		const db = openMemoryDb();
		recordMaintenance(
			db,
			'pool2',
			new Map([
				['scrub', [T]],
				['trim', [T]],
			]),
		);
		recordMaintenance(db, 'pool2', new Map([['trim', [T + 30]]]));
		const rows = open(db);
		expect(rows).toHaveLength(2);
		expect(rows.find(r => r.kind === 'scrub')!.ended_at).toBe(T);
		expect(rows.find(r => r.kind === 'trim')!.ended_at).toBeNull();
	});

	test('a kind that returns later opens a second span, not a resurrected one', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 600]]]));
		const rows = open(db);
		expect(rows).toHaveLength(2);
		expect(rows[1]).toMatchObject({ started_at: T + 600, ended_at: null });
	});

	// /zfs/activity answers with every sample in a window either side of the
	// instant asked about, so a scrub that stopped at T is still reported at
	// T + 40. The span must end where the probe last saw it, not where the poll
	// loop last heard about it.
	test('a span ends at the sighting, not at the tick that reported it', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		// Tick at T + 40 still gets the stale T sample back from the window.
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		expect(open(db)[0]).toMatchObject({ started_at: T, ended_at: T });
	});

	// Samples come back newest-first inside a sliding window, so an older one
	// must never walk the last sighting backwards.
	test('an older sample does not rewind the last sighting', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 60]]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		expect(open(db)[0]!.last_seen_at).toBe(T + 60);
	});

	test('a new span opens at the earliest sample in the window', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 40, T + 5, T + 20]]]));
		expect(open(db)[0]).toMatchObject({ started_at: T + 5, last_seen_at: T + 40 });
	});

	test("the previous run's trailing samples do not become the next run's start", () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		recordMaintenance(db, 'pool2', new Map([['scrub', [T - 10, T, T + 30, T + 50]]]));
		expect(open(db)[1]).toMatchObject({ started_at: T + 30, ended_at: null, last_seen_at: T + 50 });
	});

	test('only stale samples do not reopen a closed run', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		expect(recordMaintenance(db, 'pool2', new Map([['scrub', [T - 20, T]]]))).toEqual({ opened: 0, closed: 0 });
		expect(open(db)).toHaveLength(1);
	});

	test("a back-dated sample moves an open span's start earlier", () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 15]]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', [T, T + 30]]]));
		expect(open(db)[0]).toMatchObject({ started_at: T, last_seen_at: T + 30 });
	});

	test("the previous run's trailing samples do not widen the next open span", () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		recordMaintenance(db, 'pool2', new Map([['scrub', [T + 30]]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', [T, T + 60]]]));
		expect(open(db)[1]).toMatchObject({ started_at: T + 30, last_seen_at: T + 60 });
	});

	test('pools do not interfere', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'mypool', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		expect(open(db).find(r => r.pool === 'mypool')!.ended_at).toBeNull();
	});
});

describe('closeDanglingMaintenance', () => {
	// A scrub running when the process died would otherwise stay open forever
	// and paint a bar across the entire outage.
	test('closes spans left open by an unclean shutdown', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		expect(closeDanglingMaintenance(db)).toBe(1);
		expect(open(db)[0]!.ended_at).toBe(T);
	});

	test('is a no-op when nothing is open', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		expect(closeDanglingMaintenance(db)).toBe(0);
	});
});

describe('queryMaintenanceSpans', () => {
	function seeded() {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		return db;
	}

	test('returns spans overlapping the window', () => {
		expect(queryMaintenanceSpans(seeded(), { from: T - 50, to: T + 50 })).toHaveLength(1);
	});

	test('excludes spans wholly outside the window', () => {
		expect(queryMaintenanceSpans(seeded(), { from: T + 500, to: T + 900 })).toHaveLength(0);
	});

	// An open span is running now, so it must appear in any window reaching the
	// present — otherwise a scrub in progress is invisible while it matters most.
	test('an open span shows in a window that reaches it', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['resilver', [T]]]));
		expect(queryMaintenanceSpans(db, { from: T + 1000, to: T + 2000 })).toHaveLength(1);
	});

	test('filters by pool', () => {
		const db = seeded();
		recordMaintenance(db, 'mypool', new Map([['trim', [T]]]));
		expect(queryMaintenanceSpans(db, { pool: 'mypool', from: T - 50, to: T + 50 })).toHaveLength(1);
	});
});

describe('woke_disk on a maintenance span', () => {
	// The shared lane's whole premise: "woke disk" has to mean the same thing on a
	// maintenance bar as on a process bar, or merging the two into one answer list
	// is a lie. causes/zfs.ts already writes the attribution; this is the join.
	function seeded(opts: { label?: string; pool?: string; primary?: boolean; at?: number } = {}) {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		recordMaintenance(db, 'pool2', new Map([['resilver', [T]]]));
		recordMaintenance(db, 'pool2', new Map());
		insertWake(db, {
			device: '/dev/sda',
			pool: opts.pool ?? 'pool2',
			woken_at: opts.at ?? T,
			attributions: [
				{
					process_name: opts.label ?? 'ZFS resilver',
					pool: opts.pool ?? 'pool2',
					read_count: 0,
					write_count: 0,
					first_event_at: opts.at ?? T,
					last_event_at: opts.at ?? T,
					confidence: 'high' as const,
					source: 'zfs' as const,
					is_primary: opts.primary ?? true,
				},
			],
		});
		return db;
	}
	const spans = (db: ReturnType<typeof openMemoryDb>) => queryMaintenanceSpans(db, { from: T - 1000, to: T + 1000 });

	test('a run that spun the pool up is marked', () => {
		expect(spans(seeded())[0]!.woke_disk).toBe(1);
	});

	// A wake window catches everything that was busy. Only the cause counts, the
	// same rule a process bar is painted by.
	test('a non-primary attribution does not mark it', () => {
		expect(spans(seeded({ primary: false }))[0]!.woke_disk).toBe(0);
	});

	// A pool woken by a scrub must not light up the trim bar beside it.
	test('a different kind does not mark it', () => {
		expect(spans(seeded({ label: 'ZFS trim' }))[0]!.woke_disk).toBe(0);
	});

	test('an attribution on another pool does not mark it', () => {
		const db = seeded({ pool: 'mypool' });
		expect(spans(db)[0]!.woke_disk).toBe(0);
	});

	// The wake has to fall inside the run. A scrub that started hours after the
	// pool woke did not wake it.
	test('an attribution outside the span does not mark it', () => {
		expect(spans(seeded({ at: T + 900 }))[0]!.woke_disk).toBe(0);
	});

	test('a span with no attribution at all reads 0, not null', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', [T]]]));
		expect(spans(db)[0]!.woke_disk).toBe(0);
	});

	// The SQL reconstructs the attribution's process_name as 'ZFS ' || kind.
	// zfsAttributionLabel owns that format; if it ever stops being a plain prefix
	// the join goes silently dead, so pin them together here.
	test('the label format the join assumes matches the one attributions are written with', () => {
		for (const kind of ['scrub', 'resilver', 'rebuild', 'trim', 'initialize', 'expand']) {
			expect(zfsAttributionLabel(kind)).toBe(`ZFS ${kind}`);
		}
	});
});
