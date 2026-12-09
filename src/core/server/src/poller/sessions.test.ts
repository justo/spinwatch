import { describe, test, expect } from 'bun:test';
import { SessionTable, type PoolGroup } from './sessions';

type Seconds = { reads?: number[]; writes?: number[] };

// One identity's activity in one drain tick; reads defaults to one read at `at`.
function pg(p: Partial<PoolGroup> & Seconds & { at?: number }): PoolGroup {
	const { reads = p.writes ? [] : [p.at ?? 1000], writes = [], at: _at, ...rest } = p;
	const all = [...reads, ...writes];
	return {
		process_name: 'jellyfin',
		rawProcess: 'jellyfin',
		container_id: '',
		container_name: '',
		pid: 100,
		dataset: 'tank/shared',
		pool: 'tank',
		readSeconds: new Set(reads).size,
		writeSeconds: new Set(writes).size,
		readAt: new Set(reads),
		writeAt: new Set(writes),
		firstUnix: Math.min(...all),
		lastUnix: Math.max(...all),
		enrichmentSource: null,
		knownCause: null,
		identity: {
			rawProcess: 'jellyfin',
			commandLine: '',
			parentProcess: '',
			containerId: '',
			containerName: '',
			containerImage: '',
			composeProject: '',
			composeService: '',
			cgroupPath: '',
			runtime: '',
			userId: null,
			process: 'jellyfin',
			samplePath: '/mnt/tank/shared/a.dat',
			knownCause: null,
			kbFingerprint: 'test',
		},
		...rest,
	};
}

const range = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k);
const counts = (s: { dataset: string | null; read_seconds: number; write_seconds: number; active_seconds: number }) => [
	s.dataset,
	s.read_seconds,
	s.write_seconds,
	s.active_seconds,
];

const GAP = 120;

describe('SessionTable', () => {
	test('keeps one session per dataset, each extended by its own IO (#423)', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ at: 1000 }), pg({ dataset: 'tank', at: 1000 })], 1000);
		const dirty = t.ingest([pg({ reads: [1028, 1029, 1030] })], 1030);
		expect(t.openCount()).toBe(2);
		expect(dirty.map(s => [s.dataset, s.read_seconds, s.ended_at])).toEqual([['tank/shared', 4, 1030]]);
	});

	test('alternating datasets can fragment a continuous pool run into one session per access', () => {
		const t = new SessionTable(GAP);
		let opened = 0;
		for (let i = 0; i < 960; i++) {
			const at = 1000 + i * 90;
			const dirty = t.ingest([pg({ dataset: i % 2 ? 'tank/shared' : 'tank', at: at })], at);
			for (const s of dirty) {
				if (s.id === null) {
					s.id = ++opened;
				}
			}
		}
		expect(opened).toBe(960);
	});

	test('opens a new session on first activity', () => {
		const t = new SessionTable(GAP);
		const dirty = t.ingest([pg({ at: 1000 })], 1000);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.open).toBe(true);
		expect(dirty[0]!.started_at).toBe(1000);
		expect(dirty[0]!.ended_at).toBe(1000);
		expect(t.openCount()).toBe(1);
	});

	test('activity within the gap extends one session (one row)', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ at: 1000 })], 1000);
		// Next tick, 60s later — within the 120s gap → same session extended.
		const dirty = t.ingest([pg({ reads: [1059, 1060] })], 1060);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.started_at).toBe(1000); // unchanged
		expect(dirty[0]!.ended_at).toBe(1060); // extended
		expect(dirty[0]!.read_seconds).toBe(3); // 1 + 2
		expect(dirty[0]!.sample_count).toBe(2);
		expect(t.openCount()).toBe(1); // still one logical session
	});

	test('a true idle gap splits into two sessions', () => {
		const t = new SessionTable(GAP);
		const first = t.ingest([pg({ at: 1000 })], 1000)[0]!;
		// 200s later (> 120s gap): old session finalized, new one opened.
		const dirty = t.ingest([pg({ at: 1200 })], 1200);
		expect(dirty.length).toBe(2);
		const closed = dirty.find(s => s === first)!;
		const opened = dirty.find(s => s !== first)!;
		expect(closed.open).toBe(false);
		expect(closed.ended_at).toBe(1000);
		expect(opened.open).toBe(true);
		expect(opened.started_at).toBe(1200);
		expect(t.openCount()).toBe(1);
	});

	test('idle session is finalized even with no new activity once the gap elapses', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ at: 1000 })], 1000);
		// A later tick with no activity for this identity, past the gap.
		const dirty = t.ingest([], 1200);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.open).toBe(false);
		expect(t.openCount()).toBe(0);
	});

	test('no change → no dirty rows (idle tick does nothing)', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ at: 1000 })], 1000);
		// Within the gap, but no activity this tick → session stays open, untouched.
		const dirty = t.ingest([], 1050);
		expect(dirty.length).toBe(0);
	});

	test('distinct identities get distinct sessions', () => {
		const t = new SessionTable(GAP);
		const dirty = t.ingest(
			[
				pg({ process_name: 'jellyfin', at: 1000 }),
				pg({ process_name: 'sonarr', at: 1000 }),
				// same process, different pool → different identity
				pg({
					process_name: 'jellyfin',
					pool: 'tank2',
					dataset: 'tank2/x',
					at: 1000,
				}),
			],
			1000,
		);
		expect(dirty.length).toBe(3);
		expect(dirty.map(s => s.read_seconds)).toEqual([1, 1, 1]);
		expect(t.openCount()).toBe(3);
	});

	test('high-throughput single identity stays one session (row count tracks cardinality, not IO)', () => {
		const t = new SessionTable(GAP);
		let last = 0;
		for (let i = 0; i < 1000; i++) {
			const ts = 1000 + i; // one event per second, always within the gap
			const dirty = t.ingest([pg({ at: ts })], ts);
			last = dirty.length;
		}
		expect(last).toBe(1); // each tick touches exactly one row
		expect(t.openCount()).toBe(1); // still a single session despite 1000 ticks
	});

	test('active_seconds is the union of read and write seconds', () => {
		const t = new SessionTable(GAP);
		const [s] = t.ingest([pg({ reads: [1000, 1001, 1002], writes: [1002, 1003] })], 1003);
		expect(counts(s!)).toEqual(['tank/shared', 3, 2, 4]);
	});

	test('a second split across two drains counts once', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ reads: range(1000, 10), writes: [1009] })], 1010);
		const [s] = t.ingest([pg({ reads: range(1009, 11), writes: [1009, 1010] })], 1020);
		expect(counts(s!)).toEqual(['tank/shared', 20, 2, 20]);
	});

	test('one identity on two datasets of a pool counts each second once for the pool', () => {
		const t = new SessionTable(GAP);
		const dirty = t.ingest(
			[
				pg({ dataset: 'tank/a', reads: range(1000, 10), writes: [1003] }),
				pg({ dataset: 'tank/b', reads: range(1005, 10), writes: [1003, 1020] }),
			],
			1020,
		);
		expect(dirty.map(counts)).toEqual([
			['tank/a', 10, 1, 10],
			['tank/b', 5, 1, 6],
		]);
		const later = t.ingest([pg({ dataset: 'tank/a', reads: [1014, 1021] })], 1021);
		expect(later.map(counts)).toEqual([['tank/a', 11, 1, 11]]);
	});

	test('one identity on two pools counts on each', () => {
		const t = new SessionTable(GAP);
		const dirty = t.ingest(
			[
				pg({ dataset: 'tank/a', reads: range(1000, 10) }),
				pg({ pool: 'tank2', dataset: 'tank2/a', reads: range(1000, 10) }),
			],
			1010,
		);
		expect(dirty.map(counts)).toEqual([
			['tank/a', 10, 0, 10],
			['tank2/a', 10, 0, 10],
		]);
	});

	test('a new session after an idle gap counts from scratch', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ reads: range(1000, 5) })], 1005);
		const dirty = t.ingest([pg({ reads: range(1200, 3) })], 1203);
		expect(dirty.map(s => [s.open, s.read_seconds])).toEqual([
			[false, 5],
			[true, 3],
		]);
	});

	test('finalizeAll closes every live session and clears the table', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ process_name: 'a', at: 1000 }), pg({ process_name: 'b', at: 1000 })], 1000);
		const closed = t.finalizeAll();
		expect(closed.length).toBe(2);
		expect(closed.every(s => !s.open)).toBe(true);
		expect(t.openCount()).toBe(0);
	});
});
