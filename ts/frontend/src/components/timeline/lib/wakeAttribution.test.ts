import { describe, it, expect } from 'vitest';
import type { TimelineProcessEvent, TimelineWakeEvent } from '@spinwatch/shared';
import { markWakers, WAKE_GRACE_MS } from './wakeAttribution';

const MIN = 60_000;
const T0 = 1_700_000_000_000;

const sess = (id: number, startedAt: number, endedAt: number | null, over: Partial<TimelineProcessEvent> = {}) => ({
	id,
	pool: 'tank',
	process: 'smbd',
	containerName: null,
	dataset: null,
	startedAt,
	endedAt,
	activeSeconds: 0,
	readCount: 0,
	writeCount: 0,
	open: endedAt === null,
	...over,
});

const wake = (at: number, waker: string): TimelineWakeEvent => ({ at, waker, confidence: 'high' });

describe('markWakers', () => {
	it('marks the session the wake was attributed to, and only that one', () => {
		const out = markWakers(
			[sess(1, T0, T0 + 10 * MIN), sess(2, T0 + 30 * MIN, T0 + 40 * MIN, { process: 'rsync' })],
			[wake(T0 + 5 * MIN, 'smbd')],
			T0 + 60 * MIN,
		);
		expect(out.map(s => !!s.wokeDisk)).toEqual([true, false]);
	});

	it('matches on the container name when that is all the probe resolved', () => {
		const out = markWakers(
			[sess(1, T0, T0 + 10 * MIN, { process: 'unknown', containerName: 'pool2-app' })],
			[wake(T0 + 2 * MIN, 'pool2-app')],
			T0 + 60 * MIN,
		);
		expect(out[0].wokeDisk).toBe(true);
	});

	// The access that spins a drive up predates the wake the poller detects, so a
	// wake landing just off either end of the span is still this session's doing.
	it('tolerates a poll tick of slack at either end of the span', () => {
		const s = [sess(1, T0, T0 + 10 * MIN)];
		expect(markWakers(s, [wake(T0 - WAKE_GRACE_MS + 1, 'smbd')], T0 + MIN)[0].wokeDisk).toBe(true);
		expect(markWakers(s, [wake(T0 + 10 * MIN + WAKE_GRACE_MS - 1, 'smbd')], T0 + 20 * MIN)[0].wokeDisk).toBe(true);
	});

	it('does not mark a same-named session at an unrelated time', () => {
		const out = markWakers([sess(1, T0, T0 + 10 * MIN)], [wake(T0 + 3 * 3_600_000, 'smbd')], T0 + 4 * 3_600_000);
		expect(out[0].wokeDisk).toBeFalsy();
	});

	it('measures an open session to now', () => {
		const now = T0 + 60 * MIN;
		const out = markWakers([sess(1, T0, null)], [wake(T0 + 55 * MIN, 'smbd')], now);
		expect(out[0].wokeDisk).toBe(true);
	});

	// Downstream memos key on these identities: a re-derive that changes nothing
	// must not hand them a fresh array or fresh session objects.
	it('returns the input untouched when no marking changes', () => {
		const sessions = [sess(1, T0, T0 + 10 * MIN)];
		expect(markWakers(sessions, [], T0)).toBe(sessions);
		expect(markWakers(sessions, [wake(T0 + 5 * MIN, 'rsync')], T0)).toBe(sessions);
		const marked = markWakers(sessions, [wake(T0 + 5 * MIN, 'smbd')], T0);
		expect(marked).not.toBe(sessions);
		expect(markWakers(marked, [wake(T0 + 5 * MIN, 'smbd')], T0)).toBe(marked);
	});

	it('reuses the session objects it does not change', () => {
		const sessions = [sess(1, T0, T0 + 10 * MIN), sess(2, T0 + 30 * MIN, T0 + 40 * MIN, { process: 'rsync' })];
		const out = markWakers(sessions, [wake(T0 + 5 * MIN, 'smbd')], T0 + 60 * MIN);
		expect(out[1]).toBe(sessions[1]);
	});
});
