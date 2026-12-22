import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { CaptureDrainSummary, CaptureHealthEvent } from '@spinwatch/shared';
import { CAPTURE_HEALTH_URL, applyHealthEvent, useCaptureHealth } from './useCaptureHealth';

class FakeEventSource {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSED = 2;
	static made: FakeEventSource[] = [];
	readyState = FakeEventSource.CONNECTING;
	private listeners = new Map<string, Set<(e: Event) => void>>();
	url: string;
	constructor(url: string) {
		this.url = url;
		FakeEventSource.made.push(this);
	}
	addEventListener(type: string, fn: (e: Event) => void) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type)!.add(fn);
	}
	removeEventListener(type: string, fn: (e: Event) => void) {
		this.listeners.get(type)?.delete(fn);
	}
	close() {
		this.readyState = FakeEventSource.CLOSED;
	}
	send(type: string, data: unknown) {
		for (const fn of this.listeners.get(type) ?? []) fn(new MessageEvent(type, { data: JSON.stringify(data) }));
	}
	fire(type: string, state: number) {
		this.readyState = state;
		for (const fn of this.listeners.get(type) ?? []) fn(new Event(type));
	}
}

const drain = (seq: number) => ({ seq }) as CaptureDrainSummary;
const event = (reset: boolean, seqs: number[]): CaptureHealthEvent => ({
	reset,
	state: 'active',
	reason: null,
	hooks: [],
	summaries: seqs.map(drain),
	core: { drained_at_ms: null, cursor: null, rows: null, lag: null },
});

beforeEach(() => {
	FakeEventSource.made = [];
	vi.stubGlobal('EventSource', FakeEventSource);
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('applyHealthEvent', () => {
	test('a reset replaces the history, an update appends only newer drains', () => {
		const first = applyHealthEvent(null, event(false, [1, 2]));
		const next = applyHealthEvent(first, event(false, [2, 3]));
		expect(next.summaries.map(s => s.seq)).toEqual([1, 2, 3]);
		expect(applyHealthEvent(next, event(true, [9])).summaries.map(s => s.seq)).toEqual([9]);
		const long = applyHealthEvent(
			null,
			event(
				true,
				Array.from({ length: 600 }, (_, i) => i + 1),
			),
		);
		expect(applyHealthEvent(long, event(false, [601])).summaries).toHaveLength(600);
	});
});

describe('useCaptureHealth', () => {
	test('subscribes while mounted and closes on unmount', () => {
		const { result, unmount } = renderHook(() => useCaptureHealth());
		const es = FakeEventSource.made[0]!;
		expect(es.url).toBe(CAPTURE_HEALTH_URL);
		act(() => {
			es.fire('open', FakeEventSource.OPEN);
			es.send('health', event(true, [1, 2]));
		});
		expect(result.current.connection).toBe('open');
		expect(result.current.health?.summaries).toHaveLength(2);
		unmount();
		expect(es.readyState).toBe(FakeEventSource.CLOSED);
	});

	test('reads disconnected when the server closes the stream, then reconnects', async () => {
		const { result } = renderHook(() => useCaptureHealth());
		act(() => FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED));
		expect(result.current.connection).toBe('disconnected');
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(FakeEventSource.made).toHaveLength(2);
	});
});
