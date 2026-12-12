import { describe, test, expect } from 'bun:test';
import { SessionTable, type PoolGroup } from './sessions';

const span = (from: number, to: number) => new Set(Array.from({ length: to - from + 1 }, (_, i) => from + i));

// A PoolGroup is one identity's eBPF activity within a single drain tick.
function pg(p: Partial<PoolGroup> & { firstUnix: number; lastUnix: number }): PoolGroup {
	const process = p.process_name ?? 'jellyfin';
	return {
		process_name: process,
		rawProcess: process,
		container_id: '',
		container_name: '',
		pid: 100,
		dataset: null,
		pool: 'tank',
		readCount: 1,
		writeCount: 0,
		enrichmentSource: null,
		knownCause: null,
		identity: {
			rawProcess: process,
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
			process,
			samplePath: '',
			knownCause: null,
			kbFingerprint: 'test',
		},
		seconds: span(p.firstUnix, p.lastUnix),
		...p,
	};
}

const GAP = 120;

describe('SessionTable', () => {
	test('opens a new session on first activity', () => {
		const t = new SessionTable(GAP);
		const dirty = t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.open).toBe(true);
		expect(dirty[0]!.started_at).toBe(1000);
		expect(dirty[0]!.ended_at).toBe(1000);
		expect(t.openCount()).toBe(1);
	});

	test('activity within the gap extends one session (one row)', () => {
		const t = new SessionTable(GAP);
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
		const t = new SessionTable(GAP);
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
		const t = new SessionTable(GAP);
		t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000);
		// A later tick with no activity for this identity, past the gap.
		const dirty = t.ingest([], 1200);
		expect(dirty.length).toBe(1);
		expect(dirty[0]!.open).toBe(false);
		expect(t.openCount()).toBe(0);
	});

	test('no change → no dirty rows (idle tick does nothing)', () => {
		const t = new SessionTable(GAP);
		t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000);
		// Within the gap, but no activity this tick → session stays open, untouched.
		const dirty = t.ingest([], 1050);
		expect(dirty.length).toBe(0);
	});

	test('distinct identities get distinct sessions', () => {
		const t = new SessionTable(GAP);
		const dirty = t.ingest(
			[
				pg({ process_name: 'jellyfin', firstUnix: 1000, lastUnix: 1000 }),
				pg({ process_name: 'sonarr', firstUnix: 1000, lastUnix: 1000 }),
				// same process, different pool → different identity
				pg({ process_name: 'jellyfin', pool: 'tank2', firstUnix: 1000, lastUnix: 1000 }),
			],
			1000,
		);
		expect(dirty.length).toBe(3);
		expect(t.openCount()).toBe(3);
	});

	test('high-throughput single identity stays one session (row count tracks cardinality, not IO)', () => {
		const t = new SessionTable(GAP);
		let last = 0;
		for (let i = 0; i < 1000; i++) {
			const ts = 1000 + i; // one event per second, always within the gap
			const dirty = t.ingest([pg({ firstUnix: ts, lastUnix: ts, readCount: 50 })], ts);
			last = dirty.length;
		}
		expect(last).toBe(1); // each tick touches exactly one row
		expect(t.openCount()).toBe(1); // still a single session despite 1000 ticks
	});

	test('every session is eBPF activity', () => {
		const t = new SessionTable(GAP);
		expect(t.ingest([pg({ firstUnix: 1000, lastUnix: 1000 })], 1000)[0]!.capture_kind).toBe('ebpf_activity');
	});

	test('active_seconds counts each observed second once, across drains', () => {
		const t = new SessionTable(GAP);
		let s = t.ingest([pg({ firstUnix: 1000, lastUnix: 1004 })], 1005)[0]!;
		expect(s.active_seconds).toBe(5);
		// A later drain repeating seconds 1003-1004 adds only the new ones.
		s = t.ingest([pg({ firstUnix: 1003, lastUnix: 1006 })], 1007)[0]!;
		expect(s.active_seconds).toBe(7);
		// Gaps between seconds are not active.
		s = t.ingest([pg({ firstUnix: 1010, lastUnix: 1020, seconds: new Set([1010, 1020]) })], 1021)[0]!;
		expect(s.active_seconds).toBe(9);
	});

	test('finalizeAll closes every live session and clears the table', () => {
		const t = new SessionTable(GAP);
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
