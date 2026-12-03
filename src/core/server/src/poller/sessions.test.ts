import { describe, test, expect } from 'bun:test';
import { SessionTable, type PoolGroup } from './sessions';

// A PoolGroup is one identity's coalesced activity within a single drain tick.
function pg(p: Partial<PoolGroup> & { firstUnix: number; lastUnix: number }): PoolGroup {
	return {
		process_name: 'jellyfin',
		rawProcess: 'jellyfin',
		container_id: '',
		container_name: '',
		pid: 100,
		dataset: 'tank/shared',
		pool: 'tank',
		readCount: 1,
		writeCount: 0,
		dirCount: 0,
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
		...p,
	};
}

const GAP = 120;
const SAMPLE = 10;

describe('SessionTable', () => {
	test('keeps one session per dataset, each extended by its own IO (#423)', () => {
		const t = new SessionTable(GAP, SAMPLE);
		t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 }), pg({ dataset: 'tank', firstUnix: 1000, lastUnix: 1000 })], 1000);
		const dirty = t.ingest([pg({ firstUnix: 1030, lastUnix: 1030, readCount: 3 })], 1030);
		expect(t.openCount()).toBe(2);
		expect(dirty.map(s => [s.dataset, s.read_count, s.ended_at])).toEqual([['tank/shared', 4, 1030]]);
	});

	test('alternating datasets can fragment a continuous pool run into one session per access', () => {
		const t = new SessionTable(GAP, SAMPLE);
		let opened = 0;
		for (let i = 0; i < 960; i++) {
			const at = 1000 + i * 90;
			const dirty = t.ingest([pg({ dataset: i % 2 ? 'tank/shared' : 'tank', firstUnix: at, lastUnix: at })], at);
			for (const s of dirty) {
				if (s.id === null) {
					s.id = ++opened;
				}
			}
		}
		expect(opened).toBe(960);
	});

	// One ls and a long scan both open a session; the count and span tell them apart (#613).
	test('a scan accumulates dir_count across its ticks', () => {
		const t = new SessionTable(GAP, SAMPLE);
		t.ingest([pg({ firstUnix: 1000, lastUnix: 1000, readCount: 0, dirCount: 1 })], 1000);
		const dirty = t.ingest([pg({ firstUnix: 1010, lastUnix: 1010, readCount: 0, dirCount: 900 })], 1010);
		expect(dirty.map(s => [s.dir_count, s.read_count, s.started_at, s.ended_at])).toEqual([[901, 0, 1000, 1010]]);
	});

	test('opens a new session on first activity', () => {
		const t = new SessionTable(GAP, SAMPLE);
		const dirty = t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.open).toBe(true);
		expect(dirty[0]!.started_at).toBe(1000);
		expect(dirty[0]!.ended_at).toBe(1000);
		expect(t.openCount()).toBe(1);
	});

	test('activity within the gap extends one session (one row)', () => {
		const t = new SessionTable(GAP, SAMPLE);
		t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000);
		// Next tick, 60s later — within the 120s gap → same session extended.
		const dirty = t.ingest([pg({ firstUnix: 1060, lastUnix: 1060, readCount: 2 })], 1060);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.started_at).toBe(1000); // unchanged
		expect(dirty[0]!.ended_at).toBe(1060); // extended
		expect(dirty[0]!.read_count).toBe(3); // 1 + 2
		expect(dirty[0]!.sample_count).toBe(2);
		expect(t.openCount()).toBe(1); // still one logical session
	});

	test('a true idle gap splits into two sessions', () => {
		const t = new SessionTable(GAP, SAMPLE);
		const first = t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000)[0]!;
		// 200s later (> 120s gap): old session finalized, new one opened.
		const dirty = t.ingest([pg({ firstUnix: 1200, lastUnix: 1200 })], 1200);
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
		const t = new SessionTable(GAP, SAMPLE);
		t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000);
		// A later tick with no activity for this identity, past the gap.
		const dirty = t.ingest([], 1200);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.open).toBe(false);
		expect(t.openCount()).toBe(0);
	});

	test('no change → no dirty rows (idle tick does nothing)', () => {
		const t = new SessionTable(GAP, SAMPLE);
		t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000);
		// Within the gap, but no activity this tick → session stays open, untouched.
		const dirty = t.ingest([], 1050);
		expect(dirty.length).toBe(0);
	});

	test('distinct identities get distinct sessions', () => {
		const t = new SessionTable(GAP, SAMPLE);
		const dirty = t.ingest(
			[
				pg({ process_name: 'jellyfin', firstUnix: 1000, lastUnix: 1000 }),
				pg({ process_name: 'sonarr', firstUnix: 1000, lastUnix: 1000 }),
				// same process, different pool → different identity
				pg({
					process_name: 'jellyfin',
					pool: 'tank2',
					dataset: 'tank2/x',
					firstUnix: 1000,
					lastUnix: 1000,
				}),
			],
			1000,
		);
		expect(dirty.length).toBe(3);
		expect(t.openCount()).toBe(3);
	});

	test('high-throughput single identity stays one session (row count tracks cardinality, not IO)', () => {
		const t = new SessionTable(GAP, SAMPLE);
		let last = 0;
		for (let i = 0; i < 1000; i++) {
			const ts = 1000 + i; // one event per second, always within the gap
			const dirty = t.ingest([pg({ firstUnix: ts, lastUnix: ts, readCount: 50 })], ts);
			last = dirty.length;
		}
		expect(last).toBe(1); // each tick touches exactly one row
		expect(t.openCount()).toBe(1); // still a single session despite 1000 ticks
	});

	test('active_seconds floors at 1 per active tick and caps at the sample interval', () => {
		const t = new SessionTable(GAP, 10);
		// single-instant tick → at least 1s
		let s = t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000)[0]!;
		expect(s.active_seconds).toBe(1);
		// wide span within the gap → capped at sample interval (10)
		s = t.ingest([pg({ firstUnix: 1005, lastUnix: 1100 })], 1100)[0]!;
		expect(s.active_seconds).toBe(11); // 1 + min(95, 10)
	});

	test('finalizeAll closes every live session and clears the table', () => {
		const t = new SessionTable(GAP, SAMPLE);
		t.ingest(
			[
				pg({ process_name: 'a', firstUnix: 1000, lastUnix: 1000 }),
				pg({ process_name: 'b', firstUnix: 1000, lastUnix: 1000 }),
			],
			1000,
		);
		const closed = t.finalizeAll();
		expect(closed.length).toBe(2);
		expect(closed.every(s => !s.open)).toBe(true);
		expect(t.openCount()).toBe(0);
	});
});
