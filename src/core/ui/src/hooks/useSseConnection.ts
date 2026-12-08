import { useEffect } from 'react';
import { useStore } from '../store';
import { auth as authApi, AUTH_EXPIRED_EVENT, type Tier, type WakeEvent, type Alert } from '../api';

const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;

export function useSseConnection(): void {
	useEffect(() => {
		let es: EventSource | null = null;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let retryMs = RETRY_MIN_MS;
		let disposed = false;
		let opened = false;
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
		const onOpen = () => {
			retryMs = RETRY_MIN_MS;
			useStore.getState().setConnectionStatus('connected');
			useStore.getState().setConnectionError(null);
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
			if (useStore.getState().drives[d.disk_id] === undefined) {
				reloadForUnknownDisk();
				return;
			}
			useStore.getState().updateDrive({
				id: d.disk_id,
				current_raw_state: d.raw_state,
				current_tier: d.tier,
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

		const onWake = (e: MessageEvent) => {
			const event = JSON.parse(e.data) as WakeEvent;
			// A pool wake bumps the count of every member drive that spun up (#23).
			for (const d of event.disks) {
				const drive = useStore.getState().drives[d.disk_id];
				if (drive) {
					useStore.getState().updateDrive({
						id: d.disk_id,
						wake_count_24h: drive.wake_count_24h + 1,
					});
				}
			}
			useStore.getState().setLatestWakeEvent(event);
		};

		const onWakeAttribution = (e: MessageEvent) => {
			useStore.getState().setLatestWakeEvent({ ...(JSON.parse(e.data) as WakeEvent), attribution_updated: true });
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
			if (!es || es.readyState !== EventSource.CLOSED) {
				useStore.getState().setConnectionStatus('connecting');
				if (opened) useStore.getState().setConnectionError('SSE connection interrupted');
				return;
			}
			useStore.getState().setConnectionStatus('disconnected');
			useStore.getState().setConnectionError('SSE connection closed');
			detach();
			void checkAuthThenRetry();
		};

		// The stream cannot say why it closed, so ask: a lapsed session goes back to login.
		const checkAuthThenRetry = async () => {
			try {
				const status = await authApi.status();
				if (disposed) return;
				if (!status.authenticated) {
					window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
					return;
				}
			} catch {
				// Server unreachable: keep retrying.
			}
			if (disposed) return;
			retryTimer = setTimeout(connect, retryMs);
			retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
		};

		const detach = () => {
			if (!es) return;
			es.removeEventListener('open', onOpen);
			es.removeEventListener('state', onState);
			es.removeEventListener('wake', onWake);
			es.removeEventListener('wake-attribution', onWakeAttribution);
			es.removeEventListener('alert', onAlert);
			es.removeEventListener('error', onError);
			es.close();
			es = null;
		};

		const connect = () => {
			if (disposed) return;
			useStore.getState().setConnectionStatus('connecting');
			es = new EventSource('/api/stream');
			es.addEventListener('open', onOpen);
			es.addEventListener('state', onState);
			es.addEventListener('wake', onWake);
			es.addEventListener('wake-attribution', onWakeAttribution);
			es.addEventListener('alert', onAlert);
			es.addEventListener('error', onError);
		};

		connect();
		return () => {
			disposed = true;
			if (retryTimer) clearTimeout(retryTimer);
			detach();
		};
	}, []);
}
