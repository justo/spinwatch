import { makeDisk } from '../test/diskFixture';
import { GENERIC_PROFILE } from '../test/profileFixture';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { AUTH_WAIT_MS, SILENCE_MS, STALE_AFTER_MS, useSseConnection } from './useSseConnection';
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

const { loadDrives, loadAlerts } = useStore.getState();

beforeEach(() => {
	FakeEventSource.made = [];
	useStore.setState({
		connectionStale: false,
		loadDrives: vi.fn(() => Promise.resolve()),
		loadAlerts: vi.fn(() => Promise.resolve()),
	});
	vi.stubGlobal('EventSource', FakeEventSource);
	vi.useFakeTimers();
});

afterEach(() => {
	useStore.setState({ loadDrives, loadAlerts, connectionStale: false });
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('useSseConnection (#528)', () => {
	test('a late member adds one drive wake without recounting the leader on attribution changes', () => {
		const { drives, latestWakeEvent } = useStore.getState();
		try {
			const disk = (id: number, count: number) => ({
				id,
				device: 'disk' + id,
				label: null,
				pool: 'tank',
				model: null,
				serial: null,
				last_seen_at: null,
				present: true,
				spec_id: null,
				current_raw_state: null,
				current_tier: null,
				last_state_change: null,
				wake_count_24h: count,
				wake_count_7d: count,
				profile: GENERIC_PROFILE,
			});
			useStore.setState({
				drives: { 1: disk(1, 1), 2: disk(2, 0) },
				wakes: { range: { start: 0, end: Infinity }, events: [] },
			});
			renderHook(() => useSseConnection());
			const es = FakeEventSource.made[0]!;
			const event = { id: 1, disks: [{ disk_id: 1 }, { disk_id: 2 }] };
			es.send('wake-attribution', { ...event, joined_disk_ids: [2] });
			es.send('wake-attribution', event);
			expect(useStore.getState().drives[1]?.wake_count_24h).toBe(1);
			expect(useStore.getState().drives[2]?.wake_count_24h).toBe(1);
			expect(useStore.getState().wakes!.events).toMatchObject([{ id: 1, disk_ids: [1, 2] }]);
		} finally {
			useStore.setState({ drives, latestWakeEvent, wakes: null });
		}
	});

	test('a level the drive moves into live joins the ones it was seen in', () => {
		const { drives } = useStore.getState();
		try {
			useStore.setState({ drives: { 1: makeDisk({ observed_states: ['ACTIVE'] }) } });
			renderHook(() => useSseConnection());
			const es = FakeEventSource.made[0]!;
			es.send('state', { disk_id: 1, raw_state: 'STANDBY_Z', tier: 'sleep', recorded_at: 1 });
			es.send('state', { disk_id: 1, raw_state: 'ACTIVE or IDLE', tier: 'spinning', recorded_at: 2 });
			expect(useStore.getState().drives[1]?.observed_states).toEqual(['ACTIVE', 'STANDBY_Z']);
		} finally {
			useStore.setState({ drives });
		}
	});

	test('the opening ping reloads nothing, on a first stream or after the open of a reconnect', () => {
		const { loadDrives, loadAlerts, latestWakeEvent } = useStore.getState();
		renderHook(() => useSseConnection());
		const es = FakeEventSource.made[0]!;
		es.fire('open', FakeEventSource.OPEN);
		es.send('ping', { ts: 1 });
		expect(loadDrives).not.toHaveBeenCalled();
		es.fire('error', FakeEventSource.CONNECTING);
		es.fire('open', FakeEventSource.OPEN);
		expect(loadDrives).toHaveBeenCalledTimes(1);
		es.send('ping', { ts: 2 });
		expect(loadDrives).toHaveBeenCalledTimes(1);
		expect(loadAlerts).toHaveBeenCalledTimes(1);
		expect(useStore.getState().latestWakeEvent).toBe(latestWakeEvent);
	});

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

	test('a drop that reopens within the grace period never raises the notice', async () => {
		renderHook(() => useSseConnection());
		const es = FakeEventSource.made[0]!;
		es.fire('open', FakeEventSource.OPEN);
		es.fire('error', FakeEventSource.CONNECTING);
		await vi.advanceTimersByTimeAsync(STALE_AFTER_MS - 1);
		es.fire('open', FakeEventSource.OPEN);
		await vi.advanceTimersByTimeAsync(STALE_AFTER_MS);
		expect(useStore.getState().connectionStale).toBe(false);
		expect(useStore.getState().loadDrives).toHaveBeenCalledTimes(1);
		expect(useStore.getState().loadAlerts).toHaveBeenCalledTimes(1);
	});

	test('a drop that outlasts the grace period raises the notice, and reopening clears it', async () => {
		renderHook(() => useSseConnection());
		const es = FakeEventSource.made[0]!;
		es.fire('open', FakeEventSource.OPEN);
		es.fire('error', FakeEventSource.CONNECTING);
		await vi.advanceTimersByTimeAsync(STALE_AFTER_MS - 1);
		expect(useStore.getState().connectionStale).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(useStore.getState().connectionStale).toBe(true);
		es.fire('open', FakeEventSource.OPEN);
		expect(useStore.getState().connectionStale).toBe(false);
	});

	test('a stream the browser gave up on raises the notice after the grace period and clears it once the retry connects', async () => {
		vi.spyOn(auth, 'status').mockResolvedValue({ setup_required: false, authenticated: true, user: 'admin' });
		renderHook(() => useSseConnection());
		FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
		FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(FakeEventSource.made).toHaveLength(2);
		expect(useStore.getState().connectionStale).toBe(false);
		await vi.advanceTimersByTimeAsync(STALE_AFTER_MS - 2_000);
		expect(useStore.getState().connectionStale).toBe(true);
		FakeEventSource.made[1]!.fire('open', FakeEventSource.OPEN);
		expect(useStore.getState().connectionStale).toBe(false);
	});

	test('a stream that goes silent is replaced', async () => {
		renderHook(() => useSseConnection());
		const es = FakeEventSource.made[0]!;
		es.fire('open', FakeEventSource.OPEN);
		await vi.advanceTimersByTimeAsync(SILENCE_MS - 1);
		expect(FakeEventSource.made).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(es.readyState).toBe(FakeEventSource.CLOSED);
		expect(FakeEventSource.made).toHaveLength(2);
		FakeEventSource.made[1]!.fire('open', FakeEventSource.OPEN);
		expect(useStore.getState().connectionStale).toBe(false);
	});

	test('a ping keeps the stream alive', async () => {
		renderHook(() => useSseConnection());
		const es = FakeEventSource.made[0]!;
		es.fire('open', FakeEventSource.OPEN);
		for (let i = 0; i < 4; i++) {
			await vi.advanceTimersByTimeAsync(30_000);
			es.send('ping', { ts: i });
		}
		expect(FakeEventSource.made).toHaveLength(1);
		expect(es.readyState).toBe(FakeEventSource.OPEN);
	});

	describe('coming back to the page', () => {
		let visibility: DocumentVisibilityState = 'visible';
		beforeEach(() => {
			visibility = 'visible';
			Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
		});
		afterEach(() => {
			delete (document as { visibilityState?: unknown }).visibilityState;
		});
		const setVisibility = (v: DocumentVisibilityState) => {
			visibility = v;
			document.dispatchEvent(new Event('visibilitychange'));
		};
		const hide = () => setVisibility('hidden');
		// jsdom's PageTransitionEvent drops `persisted`, so build the event the hook reads.
		const restoreFromCache = () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
		const show = () => setVisibility('visible');
		type Status = { setup_required: boolean; authenticated: boolean; user: string | null };
		// Each auth check waits until the test answers it, in whatever order it likes.
		const pendingAuthChecks = () => {
			const answers: ((s: Status) => void)[] = [];
			vi.spyOn(auth, 'status').mockImplementation(() => new Promise<Status>(r => answers.push(r)));
			return answers;
		};
		const signedIn: Status = { setup_required: false, authenticated: true, user: 'admin' };

		test('replaces a stream that went silent while the timers were paused', () => {
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
			hide();
			vi.setSystemTime(Date.now() + SILENCE_MS + 1);
			show();
			expect(FakeEventSource.made).toHaveLength(2);
			expect(FakeEventSource.made[0]!.readyState).toBe(FakeEventSource.CLOSED);
		});

		test('replaces a stream that is not open', async () => {
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CONNECTING);
			await vi.advanceTimersByTimeAsync(3_000);
			window.dispatchEvent(new Event('online'));
			expect(FakeEventSource.made).toHaveLength(2);
		});

		test('leaves a live stream alone, and does not reconnect twice in a row', () => {
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
			hide();
			vi.setSystemTime(Date.now() + 5_000);
			show();
			expect(FakeEventSource.made).toHaveLength(1);
			hide();
			vi.setSystemTime(Date.now() + SILENCE_MS);
			show();
			restoreFromCache();
			expect(FakeEventSource.made).toHaveLength(2);
		});

		test('clears a notice raised while hidden, so it does not sit there while the new stream opens', async () => {
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
			hide();
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CONNECTING);
			await vi.advanceTimersByTimeAsync(STALE_AFTER_MS);
			expect(useStore.getState().connectionStale).toBe(true);
			show();
			expect(useStore.getState().connectionStale).toBe(false);
			expect(FakeEventSource.made).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(STALE_AFTER_MS - 1);
			FakeEventSource.made[1]!.fire('open', FakeEventSource.OPEN);
			await vi.advanceTimersByTimeAsync(STALE_AFTER_MS);
			expect(useStore.getState().connectionStale).toBe(false);
		});

		test('an outage seen before hiding is not hidden again by coming back to the tab', async () => {
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CONNECTING);
			for (let i = 0; i < 4; i++) {
				await vi.advanceTimersByTimeAsync(2_500);
				hide();
				show();
			}
			expect(FakeEventSource.made.length).toBeGreaterThan(1);
			expect(useStore.getState().connectionStale).toBe(true);
		});

		test('leaves a scheduled backoff retry to fire rather than reconnecting at once', async () => {
			vi.spyOn(auth, 'status').mockResolvedValue(signedIn);
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
			await vi.advanceTimersByTimeAsync(2_000);
			FakeEventSource.made[1]!.fire('error', FakeEventSource.CLOSED);
			await vi.advanceTimersByTimeAsync(2_500);
			hide();
			show();
			expect(FakeEventSource.made).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(1_500);
			expect(FakeEventSource.made).toHaveLength(3);
		});

		test('a pageshow with no hide seen leaves a visible notice up', async () => {
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CONNECTING);
			await vi.advanceTimersByTimeAsync(STALE_AFTER_MS);
			expect(useStore.getState().connectionStale).toBe(true);
			restoreFromCache();
			expect(useStore.getState().connectionStale).toBe(true);
		});

		test('coming back while the auth check is pending leaves its retry to it', async () => {
			const answers = pendingAuthChecks();
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
			for (let i = 0; i < 3; i++) {
				await vi.advanceTimersByTimeAsync(2_100);
				hide();
				show();
			}
			expect(FakeEventSource.made).toHaveLength(1);
			answers[0]!(signedIn);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(FakeEventSource.made).toHaveLength(2);
		});

		test('coming back reconnects anyway once the auth check has hung for a while', async () => {
			pendingAuthChecks();
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
			hide();
			vi.setSystemTime(Date.now() + AUTH_WAIT_MS);
			show();
			expect(FakeEventSource.made).toHaveLength(2);
		});

		test('a signed-out answer for a stream already replaced does not send a working session to login', async () => {
			const answers = pendingAuthChecks();
			const expired = vi.fn();
			window.addEventListener(AUTH_EXPIRED_EVENT, expired);
			try {
				renderHook(() => useSseConnection());
				FakeEventSource.made[0]!.fire('open', FakeEventSource.OPEN);
				FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
				hide();
				vi.setSystemTime(Date.now() + AUTH_WAIT_MS);
				show();
				FakeEventSource.made[1]!.fire('open', FakeEventSource.OPEN);
				answers[0]!({ setup_required: false, authenticated: false, user: null });
				await vi.advanceTimersByTimeAsync(0);
				expect(expired).not.toHaveBeenCalled();
				expect(FakeEventSource.made[1]!.readyState).toBe(FakeEventSource.OPEN);
			} finally {
				window.removeEventListener(AUTH_EXPIRED_EVENT, expired);
			}
		});

		test('overlapping auth checks schedule one retry, which nothing then tears down', async () => {
			const answers = pendingAuthChecks();
			renderHook(() => useSseConnection());
			FakeEventSource.made[0]!.fire('error', FakeEventSource.CLOSED);
			hide();
			vi.setSystemTime(Date.now() + AUTH_WAIT_MS);
			show();
			FakeEventSource.made[1]!.fire('error', FakeEventSource.CLOSED);
			answers[0]!(signedIn);
			answers[1]!(signedIn);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(FakeEventSource.made).toHaveLength(3);
			FakeEventSource.made[2]!.fire('open', FakeEventSource.OPEN);
			await vi.advanceTimersByTimeAsync(SILENCE_MS - 1);
			expect(FakeEventSource.made).toHaveLength(3);
			expect(FakeEventSource.made[2]!.readyState).toBe(FakeEventSource.OPEN);
		});
	});
});
