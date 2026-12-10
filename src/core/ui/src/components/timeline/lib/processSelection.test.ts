import { describe, test, expect } from 'vitest';
import type { TimelineCauseEvent, TimelineProcessEvent } from '@spinwatch/shared';
import { causeFromDatum, identityFromDatum, sessionFromDatum } from './processSelection';

function txg(id: number, at: number, over: Partial<TimelineCauseEvent> = {}): TimelineCauseEvent {
	return {
		kind: 'cause',
		id,
		pool: 'tank',
		source: 'txg',
		name: 'ZFS txg sync',
		detail: `txg ${id}`,
		confidence: 'high',
		startedAt: at,
		endedAt: at,
		open: false,
		wokeDisk: true,
		...over,
	};
}

function ev(id: number, identityId: number | null): TimelineProcessEvent {
	return {
		id,
		pool: 'tank',
		process: 'middlewared',
		rawProcess: null,
		knownCause: null,
		identityId,
		containerName: null,
		containerImage: null,
		composeProject: null,
		composeService: null,
		dataset: null,
		startedAt: 0,
		endedAt: 100,
		activeSeconds: 100,
		readCount: 0,
		writeCount: 0,
		open: false,
	};
}

describe('identityFromDatum', () => {
	test('takes the identity off a single session', () => {
		expect(identityFromDatum(ev(1, 42))).toBe(42);
	});

	test('a session with no identity resolves to null', () => {
		// Sessions recorded before identities existed (#78) still render as bars;
		// they simply have no depth to open.
		expect(identityFromDatum(ev(1, null))).toBeNull();
	});

	test('a cluster whose sessions share one identity resolves to it', () => {
		// The common cluster shape: one chatty process sampled repeatedly.
		expect(identityFromDatum([ev(1, 7), ev(2, 7), ev(3, 7)])).toBe(7);
	});

	test('a cluster spanning several identities resolves to null', () => {
		// There is no single right answer, and picking the largest would open a
		// panel about a process the user did not point at.
		expect(identityFromDatum([ev(1, 7), ev(2, 8)])).toBeNull();
	});

	test('a cluster of identity-less sessions resolves to null', () => {
		expect(identityFromDatum([ev(1, null), ev(2, null)])).toBeNull();
	});

	test('a cluster mixing an identity with an identity-less session resolves to null', () => {
		// Two distinct values, one of them null — not "the one real identity".
		expect(identityFromDatum([ev(1, 7), ev(2, null)])).toBeNull();
	});

	test('an empty datum resolves to null rather than throwing', () => {
		expect(identityFromDatum([])).toBeNull();
		expect(identityFromDatum(null)).toBeNull();
		expect(identityFromDatum(undefined)).toBeNull();
	});
});

describe('sessionFromDatum', () => {
	function run(id: number, p: Partial<TimelineProcessEvent> = {}): TimelineProcessEvent {
		return { ...ev(id, 7), ...p };
	}

	test('carries one session verbatim', () => {
		const span = sessionFromDatum(run(1, { startedAt: 1000, endedAt: 5000, readCount: 12, writeCount: 3 }));
		expect(span).toMatchObject({
			count: 1,
			startedAt: 1000,
			endedAt: 5000,
			countUnit: 'file_events',
			readCount: 12,
			writeCount: 3,
		});
	});

	test('a verified writer wake carries its flush as the evidence; a cluster cannot', () => {
		const writer = run(1, {
			fromWake: true,
			wokeDisk: true,
			wakeSource: 'txg_writer',
			wakeDetail: 'Verified writer in TXG 41',
		});
		expect(sessionFromDatum(writer)).toMatchObject({
			wakeEvidence: { via: 'ZFS txg flush', detail: 'Verified writer in TXG 41', likely: false },
		});
		expect(sessionFromDatum(run(2))).toMatchObject({ wakeEvidence: null });
		expect(sessionFromDatum([writer, run(2)])).toMatchObject({ wakeEvidence: null });
	});

	test('a likely writer wake reads as likely, and its writes stay file writes', () => {
		const writer = run(1, {
			fromWake: true,
			wokeDisk: true,
			wakeSource: 'txg_candidate',
			wakeDetail: 'Wrote to tank/share before TXG 41 flushed · membership not verified',
			writeCount: 4,
		});
		expect(sessionFromDatum(writer)).toMatchObject({
			countUnit: 'calls',
			readsCounted: false,
			writeCount: 4,
			commitCount: 0,
			wakeEvidence: { via: 'ZFS txg flush', likely: true },
		});
	});

	test("a verified writer's count is TXG commits, never added to file writes", () => {
		const writer = run(1, { fromWake: true, wakeSource: 'txg_writer', writeCount: 2 });
		expect(sessionFromDatum(writer)).toMatchObject({ countUnit: null, writeCount: 0, commitCount: 2 });
		expect(sessionFromDatum([writer, run(2, { writeCount: 10 })])).toMatchObject({ writeCount: 10, commitCount: 2 });
	});

	test('a read miss is counted apart from logical reads', () => {
		const miss = run(1, { fromWake: true, wakeSource: 'disk_read', readCount: 3 });
		expect(sessionFromDatum(miss)).toMatchObject({ countUnit: null, readCount: 0, missCount: 3 });
		expect(sessionFromDatum([miss, run(2, { readCount: 5 })])).toMatchObject({
			countUnit: 'file_events',
			readCount: 5,
			missCount: 3,
		});
	});

	test('names the unit from the capture: eBPF sessions count calls, and a mix of both says so', () => {
		const ebpf = run(1, { captureKind: 'ebpf_activity', readCount: 40 });
		expect(sessionFromDatum(ebpf)).toMatchObject({ countUnit: 'calls', readCount: 40 });
		expect(sessionFromDatum(run(2, { captureKind: 'fanotify' }))).toMatchObject({ countUnit: 'file_events' });
		expect(sessionFromDatum([ebpf, run(2, { readCount: 2 })])).toMatchObject({ countUnit: 'mixed', readCount: 42 });
	});

	test('a cluster sums its runs and spans their extent', () => {
		const span = sessionFromDatum([
			run(1, { startedAt: 1000, endedAt: 2000, readCount: 5, writeCount: 1, activeSeconds: 1 }),
			run(2, { startedAt: 3000, endedAt: 4000, readCount: 7, writeCount: 2, activeSeconds: 1 }),
		]);
		expect(span).toMatchObject({
			count: 2,
			startedAt: 1000,
			endedAt: 4000,
			readCount: 12,
			writeCount: 3,
			activeSeconds: 2,
		});
	});

	test('retains cumulative dataset activity when dataset spans overlap', () => {
		const span = sessionFromDatum([
			run(1, { dataset: 'tank', startedAt: 1000, endedAt: 10000, activeSeconds: 9 }),
			run(2, { dataset: 'tank/shared', startedAt: 1000, endedAt: 10000, activeSeconds: 9 }),
		]);
		expect(span).toMatchObject({ count: 2, dataset: null, activeSeconds: 18, startedAt: 1000, endedAt: 10000 });
	});

	test('an open run leaves the cluster open-ended', () => {
		const span = sessionFromDatum([run(1, { endedAt: 2000 }), run(2, { endedAt: null, open: true })]);
		expect(span?.endedAt).toBeNull();
	});

	test('a wake anywhere in the cluster marks the whole bar', () => {
		expect(sessionFromDatum([run(1), run(2, { wokeDisk: true })])?.wokeDisk).toBe(true);
		expect(sessionFromDatum(run(1))?.wokeDisk).toBe(false);
	});

	test('a dataset is only claimed when every run agrees', () => {
		expect(sessionFromDatum([run(1, { dataset: 'tank/apps' }), run(2, { dataset: 'tank/apps' })])?.dataset).toBe(
			'tank/apps',
		);
		expect(
			sessionFromDatum([run(1, { dataset: 'tank/apps' }), run(2, { dataset: 'tank/shared' })])?.dataset,
		).toBeNull();
	});

	test('resolves to null wherever the identity does', () => {
		// Same rule, same bars: a bar that opens no panel has no run to show.
		expect(sessionFromDatum(ev(1, null))).toBeNull();
		expect(sessionFromDatum([ev(1, 7), ev(2, 8)])).toBeNull();
		expect(sessionFromDatum([])).toBeNull();
	});
});

describe('causeFromDatum', () => {
	test('takes the cause off a single bar', () => {
		expect(causeFromDatum(txg(1, 50))).toMatchObject({
			source: 'txg',
			name: 'ZFS txg sync',
			count: 1,
			detail: 'txg 1',
			confidence: 'high',
		});
	});

	test('a cluster of one cause opens it, spanning every bar', () => {
		expect(causeFromDatum([txg(1, 50), txg(2, 80)])).toMatchObject({
			count: 2,
			startedAt: 50,
			endedAt: 80,
			detail: null,
		});
	});

	test('a cluster mixing causes, or a cause and a process, opens nothing', () => {
		expect(causeFromDatum([txg(1, 50), txg(2, 80, { source: 'journal', name: 'zed' })])).toBeNull();
		expect(causeFromDatum([txg(1, 50), ev(2, 42)])).toBeNull();
	});

	test('is null for a process, which has no cause to open', () => {
		expect(causeFromDatum(ev(1, 42))).toBeNull();
		expect(identityFromDatum(txg(1, 50))).toBeNull();
	});
});
