import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../db';
import { recordMaintenance, closeDanglingMaintenance, queryMaintenanceSpans } from './maintenance';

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
		expect(recordMaintenance(db, 'pool2', new Map([['scrub', T]]))).toEqual({ opened: 1, closed: 0 });
		expect(open(db)).toEqual([{ pool: 'pool2', kind: 'scrub', started_at: T, ended_at: null, last_seen_at: T }]);
	});

	// The probe reports point samples; a six-hour scrub produces hundreds. They
	// must collapse into one bar, not hundreds of one-tick bars.
	test('extends one span across consecutive ticks', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', T + 30]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', T + 60]]));
		const rows = open(db);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ started_at: T, ended_at: null, last_seen_at: T + 60 });
	});

	// Closed at last_seen_at, not at the tick that noticed the absence: the run
	// finished somewhere between, and the last sighting is the only defensible
	// end. Closing at "now" would inflate every span by a poll interval.
	test('closes a span at the last time it was actually seen', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', T + 30]]));
		expect(recordMaintenance(db, 'pool2', new Map())).toEqual({ opened: 0, closed: 1 });
		expect(open(db)[0]).toMatchObject({ started_at: T, ended_at: T + 30 });
	});

	test('tracks concurrent kinds independently', () => {
		const db = openMemoryDb();
		recordMaintenance(
			db,
			'pool2',
			new Map([
				['scrub', T],
				['trim', T],
			]),
		);
		recordMaintenance(db, 'pool2', new Map([['trim', T + 30]]));
		const rows = open(db);
		expect(rows).toHaveLength(2);
		expect(rows.find(r => r.kind === 'scrub')!.ended_at).toBe(T);
		expect(rows.find(r => r.kind === 'trim')!.ended_at).toBeNull();
	});

	test('a kind that returns later opens a second span, not a resurrected one', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		recordMaintenance(db, 'pool2', new Map());
		recordMaintenance(db, 'pool2', new Map([['scrub', T + 600]]));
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
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		// Tick at T + 40 still gets the stale T sample back from the window.
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		recordMaintenance(db, 'pool2', new Map());
		expect(open(db)[0]).toMatchObject({ started_at: T, ended_at: T });
	});

	// Samples come back newest-first inside a sliding window, so an older one
	// must never walk the last sighting backwards.
	test('an older sample does not rewind the last sighting', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T + 60]]));
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		expect(open(db)[0]!.last_seen_at).toBe(T + 60);
	});

	test('pools do not interfere', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		recordMaintenance(db, 'mypool', new Map([['scrub', T]]));
		recordMaintenance(db, 'pool2', new Map());
		expect(open(db).find(r => r.pool === 'mypool')!.ended_at).toBeNull();
	});
});

describe('closeDanglingMaintenance', () => {
	// A scrub running when the process died would otherwise stay open forever
	// and paint a bar across the entire outage.
	test('closes spans left open by an unclean shutdown', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		expect(closeDanglingMaintenance(db)).toBe(1);
		expect(open(db)[0]!.ended_at).toBe(T);
	});

	test('is a no-op when nothing is open', () => {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
		recordMaintenance(db, 'pool2', new Map());
		expect(closeDanglingMaintenance(db)).toBe(0);
	});
});

describe('queryMaintenanceSpans', () => {
	function seeded() {
		const db = openMemoryDb();
		recordMaintenance(db, 'pool2', new Map([['scrub', T]]));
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
		recordMaintenance(db, 'pool2', new Map([['resilver', T]]));
		expect(queryMaintenanceSpans(db, { from: T + 1000, to: T + 2000 })).toHaveLength(1);
	});

	test('filters by pool', () => {
		const db = seeded();
		recordMaintenance(db, 'mypool', new Map([['trim', T]]));
		expect(queryMaintenanceSpans(db, { pool: 'mypool', from: T - 50, to: T + 50 })).toHaveLength(1);
	});
});
