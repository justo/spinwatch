import { normalizeRawPowerState, STREAM_PING_MS } from '@spinwatch/shared';
import { useEffect } from 'react';
import { type Alert, AUTH_EXPIRED_EVENT, auth as authApi, type Tier, type WakeEvent } from '../api';
import { useStore } from '../store';

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;
// Past the browser's own ~3 s retry plus a TLS handshake, so a routine drop never shows.
export const STALE_AFTER_MS = 10_000;
// Two missed pings and some slack. iOS Safari can leave a stream open but silent for good.
export const SILENCE_MS = 2 * STREAM_PING_MS + 5_000;
// Coming back to the page waits this long on a pending auth check before reconnecting anyway.
export const AUTH_WAIT_MS = 15_000;

export function useSseConnection(): void {
	useEffect(() => {
		let es: EventSource | null = null;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let staleTimer: ReturnType<typeof setTimeout> | null = null;
		let silenceTimer: ReturnType<typeof setTimeout> | null = null;
		let retryMs = RETRY_MIN_MS;
		let disposed = false;
		let opened = false;
		let attempt = 0;
		let attemptAt = 0;
		let heardAt = 0;
		// When the stream last stopped being open; the notice measures the outage from here.
		let downSince: number | null = null;
		let hiddenAt = 0;
		// The attempt whose closed stream is waiting on the auth check; that check schedules its retry.
		let authFor = -1;
		let authAt = 0;
		// A state event for a disk the store has never loaded (first discovery, after
		// setup) carries too little to draw it; reload the list, once per burst.
		let reloading = false;
		let reloadAgain = false;
		const reloadForUnknownDisk = () => {
			if (reloading) {
				reloadAgain = true;
				return;
			}
			reloading = true;
			useStore
				.getState()
				.loadDrives()
				.finally(() => {
					reloading = false;
					if (reloadAgain && !disposed) {
						reloadAgain = false;
						reloadForUnknownDisk();
					}
				});
		};
		const clearStaleTimer = () => {
			if (staleTimer) clearTimeout(staleTimer);
			staleTimer = null;
		};

		const markDown = (restart = false) => {
			if (downSince !== null && !restart) return;
			downSince = Date.now();
			clearStaleTimer();
			useStore.getState().setConnectionStale(false);
			staleTimer = setTimeout(() => {
				staleTimer = null;
				useStore.getState().setConnectionStale(true);
			}, STALE_AFTER_MS);
		};

		// Any event, ping included, proves the stream is alive; silence gets a fresh one.
		const heard = () => {
			heardAt = Date.now();
			if (silenceTimer) clearTimeout(silenceTimer);
			silenceTimer = setTimeout(connect, SILENCE_MS);
		};

		const onOpen = () => {
			retryMs = RETRY_MIN_MS;
			downSince = null;
			clearStaleTimer();
			useStore.getState().setConnectionStatus('connected');
			useStore.getState().setConnectionStale(false);
			// A reconnect may have missed state or alert events; reload what they carried.
			if (opened) {
				void useStore.getState().loadDrives();
				void useStore.getState().loadAlerts();
			}
			opened = true;
		};

		const onState = (e: MessageEvent) => {
			const d = JSON.parse(e.data) as {
				disk_id: number;
				raw_state: string;
				tier: Tier;
				recorded_at: number;
			};
			const known = useStore.getState().drives[d.disk_id];
			if (known === undefined) {
				reloadForUnknownDisk();
				return;
			}
			useStore.getState().updateDrive({
				id: d.disk_id,
				current_raw_state: d.raw_state,
				current_tier: d.tier,
				// Readings that name no power level are ignored where these are listed.
				observed_states: [...new Set([...(known.observed_states ?? []), normalizeRawPowerState(d.raw_state)])],
				last_state_change: d.recorded_at,
				// The probe just reported this disk, so it is present by definition —
				// without this a drive that returns stays drawn as missing until the
				// next full reload of the disk list (#286).
				last_seen_at: d.recorded_at,
				present: true,
			});
			// Extend the drive's timeline history too, or the bars sit frozen until the
			// next periodic reload while the status dot beside them already flipped.
			// This also steps the shared now-marker to the event, so the marker and the
			// bar it belongs to move in the same commit.
			const drive = useStore.getState().drives[d.disk_id];
			if (drive) {
				useStore.getState().applyLiveState(drive.serial ?? drive.device, d.recorded_at * 1000, d.raw_state, d.tier);
			}
		};

		const countWake = (id: number) => {
			const drive = useStore.getState().drives[id];
			if (drive)
				useStore
					.getState()
					.updateDrive({ id, wake_count_24h: drive.wake_count_24h + 1, wake_count_7d: drive.wake_count_7d + 1 });
		};
		const holdWake = (e: WakeEvent) =>
			useStore.getState().applyLiveWake({
				id: e.id,
				woken_at: e.woken_at,
				pool: e.pool,
				disk_ids: e.disks.map(d => d.disk_id),
			});
		const onWake = (e: MessageEvent) => {
			const event = JSON.parse(e.data) as WakeEvent;
			for (const d of event.disks) countWake(d.disk_id);
			holdWake(event);
			useStore.getState().setLatestWakeEvent(event);
		};

		const onWakeAttribution = (e: MessageEvent) => {
			const { joined_disk_ids, ...event } = JSON.parse(e.data) as WakeEvent & { joined_disk_ids?: number[] };
			for (const id of joined_disk_ids ?? []) countWake(id);
			holdWake(event);
			useStore.getState().setLatestWakeEvent({ ...event, attribution_updated: true });
		};

		const onAlert = (e: MessageEvent) => {
			const alert = JSON.parse(e.data) as Alert;
			// The engine emits the full row on raise/change/clear; the store drops it
			// when it arrives cleared.
			useStore.getState().upsertAlert(alert);
		};

		// EventSource retries a dropped stream by itself (CONNECTING) but gives up for
		// good on a non-200 answer (CLOSED): a 502 mid-redeploy, or a 401.
		const onError = () => {
			markDown();
			if (!es || es.readyState !== EventSource.CLOSED) {
				useStore.getState().setConnectionStatus('connecting');
				return;
			}
			useStore.getState().setConnectionStatus('disconnected');
			detach();
			void checkAuthThenRetry();
		};

		// The stream cannot say why it closed, so ask: a lapsed session goes back to login.
		const checkAuthThenRetry = async () => {
			const asked = attempt;
			authFor = asked;
			authAt = Date.now();
			try {
				const status = await authApi.status();
				// A newer attempt owns the stream now; this answer is about one that is gone.
				if (disposed || asked !== attempt) return;
				if (!status.authenticated) {
					window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
					return;
				}
			} catch {
				// Server unreachable: keep retrying.
			}
			if (disposed || asked !== attempt) return;
			authFor = -1;
			if (retryTimer) clearTimeout(retryTimer);
			retryTimer = setTimeout(connect, retryMs);
			retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
		};

		const handlers: Record<string, (e: MessageEvent) => void> = {
			open: onOpen,
			ping: () => {},
			state: onState,
			wake: onWake,
			'wake-attribution': onWakeAttribution,
			alert: onAlert,
		};
		const onEvent = (e: Event) => {
			heard();
			handlers[e.type]?.(e as MessageEvent);
		};

		const detach = () => {
			if (silenceTimer) clearTimeout(silenceTimer);
			silenceTimer = null;
			if (!es) return;
			for (const type of Object.keys(handlers)) es.removeEventListener(type, onEvent);
			es.removeEventListener('error', onError);
			es.close();
			es = null;
		};

		const connect = () => {
			if (disposed) return;
			detach();
			if (retryTimer) clearTimeout(retryTimer);
			retryTimer = null;
			attempt++;
			attemptAt = Date.now();
			useStore.getState().setConnectionStatus('connecting');
			es = new EventSource('/api/stream');
			for (const type of Object.keys(handlers)) es.addEventListener(type, onEvent);
			es.addEventListener('error', onError);
			heard();
			markDown();
		};

		// iOS Safari leaves a backgrounded page's stream dead without an error, and its
		// timers paused, so check again whenever the page comes back.
		const onResume = (fromHidden: boolean) => {
			if (document.visibilityState !== 'visible') return;
			// An outage that began out of sight gets its grace period from now, so the
			// notice does not flash while the new stream opens; one seen before hiding does not.
			if (fromHidden && hiddenAt > 0 && downSince !== null && downSince >= hiddenAt) markDown(true);
			if (fromHidden) hiddenAt = 0;
			if (es?.readyState === EventSource.OPEN && Date.now() - heardAt < SILENCE_MS) return;
			// A scheduled or pending retry is the backoff at work; leave it to fire.
			if (retryTimer || Date.now() - attemptAt < RETRY_MIN_MS) return;
			if (authFor === attempt && Date.now() - authAt < AUTH_WAIT_MS) return;
			connect();
		};
		const onVisibility = () => {
			if (document.visibilityState === 'hidden') hiddenAt = Date.now();
			else onResume(true);
		};
		const onPageHide = () => {
			hiddenAt = Date.now();
		};
		const onPageShow = (e: PageTransitionEvent) => {
			if (e.persisted) onResume(true);
		};
		const onOnline = () => onResume(false);

		connect();
		document.addEventListener('visibilitychange', onVisibility);
		window.addEventListener('pagehide', onPageHide);
		window.addEventListener('pageshow', onPageShow);
		window.addEventListener('online', onOnline);
		return () => {
			disposed = true;
			document.removeEventListener('visibilitychange', onVisibility);
			window.removeEventListener('pagehide', onPageHide);
			window.removeEventListener('pageshow', onPageShow);
			window.removeEventListener('online', onOnline);
			if (retryTimer) clearTimeout(retryTimer);
			clearStaleTimer();
			detach();
		};
	}, []);
}
