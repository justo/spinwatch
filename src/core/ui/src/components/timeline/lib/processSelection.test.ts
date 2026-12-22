import { describe, test, expect } from 'vitest';
import type { TimelineCauseEvent, TimelineProcessEvent } from '@spinwatch/shared';
import { causeFromDatum, groupFromDatum, identityFromDatum, sessionFromDatum } from './processSelection';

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

describe('groupFromDatum', () => {
	test('sums one name across its identities', () => {
		expect(groupFromDatum([ev(1, 7), ev(2, 8), ev(3, null)])).toMatchObject({
			name: ev(1, 7).process,
			session: { count: 3 },
		});
	});

	test('is null for one identity, several names, a cause, or no identity at all', () => {
		expect(groupFromDatum([ev(1, 7), ev(2, 7)])).toBeNull();
		expect(groupFromDatum([ev(1, 7), { ...ev(2, 8), process: 'other' }])).toBeNull();
		expect(groupFromDatum([ev(1, 7), txg(2, 5)])).toBeNull();
		expect(groupFromDatum([ev(1, null), ev(2, null)])).toBeNull();
	});
});

describe('sessionFromDatum', () => {
	function run(id: number, p: Partial<TimelineProcessEvent> = {}): TimelineProcessEvent {
		return { ...ev(id, 7), ...p };
	}

	test('only a single logical run carries a session id', () => {
		expect(sessionFromDatum(run(1))?.sessionId).toBe(1);
		expect(sessionFromDatum(run(1, { fromWake: true }))?.sessionId).toBeUndefined();
		expect(sessionFromDatum([run(1), run(2)])?.sessionId).toBeUndefined();
	});

	test('carries one session verbatim', () => {
		const span = sessionFromDatum(run(1, { startedAt: 1000, endedAt: 5000, readCount: 12, writeCount: 3 }));
		expect(span).toMatchObject({
			count: 1,
			startedAt: 1000,
			endedAt: 5000,
			countUnit: 'calls',
			readCount: 12,
			writeCount: 3,
		});
	});

	test('a verified writer keeps its flush evidence in a cluster', () => {
		const writer = run(1, {
			fromWake: true,
			wokeDisk: true,
			wakeSource: 'txg_writer',
			wakeEvidence: [{ source: 'txg_writer', detail: 'Verified writer in TXG 41', confidence: 'high' }],
		});
		expect(sessionFromDatum(writer)).toMatchObject({
			wakeEvidence: [{ via: 'write', detail: 'Verified writer in TXG 41', confidence: 'high', likely: false }],
		});
		expect(sessionFromDatum(run(2))).toMatchObject({ wakeEvidence: [] });
		expect(sessionFromDatum([writer, run(2)])).toMatchObject({ wakeEvidence: [{ via: 'write' }] });
	});

	test('absorbed flushes retain both confidence levels without adding TXG counts to calls', () => {
		const verified = { source: 'txg_writer', detail: 'Verified writer in TXG 41', confidence: 'high' } as const;
		const likely = { source: 'txg_candidate', detail: 'Wrote before TXG 42', confidence: 'low' } as const;
		const grouped = sessionFromDatum([
			run(1, { wokeDisk: true, writeCount: 8, wakeEvidence: [verified, likely] }),
			run(2, { wokeDisk: true, writeCount: 9, wakeEvidence: [verified] }),
		]);
		expect(grouped).toMatchObject({
			writeCount: 17,
			commitCount: 0,
			countUnit: 'calls',
			wakeEvidence: [
				{ confidence: 'high', likely: false },
				{ confidence: 'low', likely: true },
			],
		});
	});

	test('a likely writer wake reads as likely, and its writes stay file writes', () => {
		const writer = run(1, {
			fromWake: true,
			wokeDisk: true,
			wakeSource: 'txg_candidate',
			wakeEvidence: [
				{
					source: 'txg_candidate',
					detail: 'Wrote to tank/share before TXG 41 flushed · membership not verified',
					confidence: 'low',
				},
			],
			writeCount: 4,
		});
		expect(sessionFromDatum(writer)).toMatchObject({
			countUnit: 'calls',
			readsCounted: false,
			writeCount: 4,
			commitCount: 0,
			wakeEvidence: [{ via: 'write', confidence: 'low', likely: true }],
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
			countUnit: 'calls',
			readCount: 5,
			missCount: 3,
		});
	});

	test('activity sessions count calls; a likely writer counts write calls only', () => {
		expect(sessionFromDatum(run(1, { readCount: 40 }))).toMatchObject({ countUnit: 'calls', readsCounted: true });
		const likely = run(2, { fromWake: true, wakeSource: 'txg_candidate', writeCount: 4 });
		expect(sessionFromDatum(likely)).toMatchObject({ countUnit: 'calls', readsCounted: false, writeCount: 4 });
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

	test('an open run leaves the cluster open, ending at the last I/O', () => {
		const span = sessionFromDatum([run(1, { endedAt: 2000 }), run(2, { endedAt: 3000, open: true })]);
		expect(span).toMatchObject({ endedAt: 3000, open: true });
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

	test('keeps possible-cause evidence on the selected cause span', () => {
		const possibleCause = {
			source: 'journal' as const,
			name: 'SMART test',
			detail: 'SMART long test · cron job',
			confidence: 'medium' as const,
		};
		expect(
			causeFromDatum(txg(4, 70, { source: 'journal', name: 'SMART test', detail: null, possibleCause })),
		).toMatchObject({
			name: 'SMART test',
			detail: null,
			possibleCause,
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
