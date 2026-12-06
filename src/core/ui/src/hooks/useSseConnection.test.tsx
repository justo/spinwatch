import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useSseConnection } from './useSseConnection';
import { useStore } from '../store';
import { auth, AUTH_EXPIRED_EVENT } from '../api';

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

beforeEach(() => {
	FakeEventSource.made = [];
	vi.stubGlobal('EventSource', FakeEventSource);
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('useSseConnection (#528)', () => {
	test('reads connecting, not connected, while the browser retries', () => {
		renderHook(() => useSseConnection());
		FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
		expect(useStore.getState().connectionStatus).toBe('connected');
		FakeEventSource.made[0]!.fire('error', FakeEventSource.CONNECTING);
		expect(useStore.getState().connectionStatus).toBe('connecting');
	});

	test('reconnects after the browser gives up', async () => {
		vi.spyOn(auth, 'status').mockResolvedValue({ setup_required: false, authenticated: true, user: 'admin' });
		renderHook(() => useSseConnection());
		FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
		expect(useStore.getState().connectionStatus).toBe('disconnected');
		await vi.advanceTimersByTimeAsync(2_000);
		expect(FakeEventSource.made).toHaveLength(2);
		expect(useStore.getState().connectionStatus).toBe('connecting');
	});

	test('a closed stream with a lapsed session goes back to login', async () => {
		vi.spyOn(auth, 'status').mockResolvedValue({ setup_required: false, authenticated: false, user: null });
		const expired = vi.fn();
		window.addEventListener(AUTH_EXPIRED_EVENT, expired);
		renderHook(() => useSseConnection());
		FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
		await vi.advanceTimersByTimeAsync(60_000);
		window.removeEventListener(AUTH_EXPIRED_EVENT, expired);
		expect(expired).toHaveBeenCalledTimes(1);
		expect(FakeEventSource.made).toHaveLength(1);
	});

	test('a state event for a disk not yet loaded reloads the list, once per burst (#486)', async () => {
		const { loadDrives: original, drives } = useStore.getState();
		const pending: (() => void)[] = [];
		const loadDrives = vi.fn(() => new Promise<void>(r => pending.push(r)));
		useStore.setState({ drives: {}, loadDrives });
		try {
			renderHook(() => useSseConnection());
			const state = (disk_id: number) => ({ disk_id, raw_state: 'UNSUPPORTED', tier: 'unsupported', recorded_at: 1 });
			FakeEventSource.made[0]!.send('state', state(1));
			FakeEventSource.made[0]!.send('state', state(2));
			expect(loadDrives).toHaveBeenCalledTimes(1);
			pending[0]!();
			await vi.advanceTimersByTimeAsync(0);
			expect(loadDrives).toHaveBeenCalledTimes(2);
			pending[1]!();
			await vi.advanceTimersByTimeAsync(0);
			expect(loadDrives).toHaveBeenCalledTimes(2);
		} finally {
			useStore.setState({ loadDrives: original, drives });
		}
	});

	test('an interruption after a good connection raises the stale notice, and reconnecting clears it', () => {
		const { loadDrives, loadAlerts } = useStore.getState();
		const reloadDrives = vi.fn(() => Promise.resolve());
		const reloadAlerts = vi.fn(() => Promise.resolve());
		useStore.setState({ loadDrives: reloadDrives, loadAlerts: reloadAlerts, connectionError: null });
		try {
			renderHook(() => useSseConnection());
			const es = FakeEventSource.made[0]!;
			es.fire('error', FakeEventSource.CONNECTING);
			expect(useStore.getState().connectionError).toBeNull();
			es.fire('open', FakeEventSource.OPEN);
			es.fire('error', FakeEventSource.CONNECTING);
			expect(useStore.getState().connectionError).not.toBeNull();
			es.fire('open', FakeEventSource.OPEN);
			expect(useStore.getState().connectionError).toBeNull();
			expect(reloadDrives).toHaveBeenCalledTimes(1);
			expect(reloadAlerts).toHaveBeenCalledTimes(1);
		} finally {
			useStore.setState({ loadDrives, loadAlerts, connectionError: null });
		}
	});

	test('a stream the browser gave up on clears its notice once the retry connects', async () => {
		vi.spyOn(auth, 'status').mockResolvedValue({ setup_required: false, authenticated: true, user: 'admin' });
		const { loadDrives, loadAlerts } = useStore.getState();
		useStore.setState({ loadDrives: vi.fn(() => Promise.resolve()), loadAlerts: vi.fn(() => Promise.resolve()) });
		try {
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
			expect(useStore.getState().connectionError).not.toBeNull();
			await vi.advanceTimersByTimeAsync(2_000);
			FakeEventSource.made[1]!.fire('open', FakeEventSource.OPEN);
			expect(useStore.getState().connectionError).toBeNull();
		} finally {
			useStore.setState({ loadDrives, loadAlerts, connectionError: null });
		}
	});
});
