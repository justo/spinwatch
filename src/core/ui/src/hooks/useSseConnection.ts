import { useEffect } from 'react';
import { useStore } from '../store';
import type { Tier, WakeEvent, Alert } from '../api';

export function useSseConnection(): void {
	useEffect(() => {
		useStore.getState().setConnectionStatus('connecting');
		const es = new EventSource('/api/stream');

		let opened = false;
		const onOpen = () => {
			useStore.getState().setConnectionStatus('connected');
			useStore.getState().setConnectionError(null);
			// A reconnect may have missed state or alert events; reload what they carried.
			if (opened) {
				useStore
					.getState()
					.loadDrives()
					.catch(() => {});
				useStore
					.getState()
					.loadAlerts()
					.catch(() => {});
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
						wake_count_today: drive.wake_count_today + 1,
					});
				}
			}
			useStore.getState().setLatestWakeEvent(event);
		};

		const onAlert = (e: MessageEvent) => {
			const alert = JSON.parse(e.data) as Alert;
			// The engine emits the full row on raise/change/clear; the store drops it
			// when it arrives cleared.
			useStore.getState().upsertAlert(alert);
		};

		const onError = () => {
			if (es.readyState === EventSource.CLOSED) {
				useStore.getState().setConnectionStatus('disconnected');
				useStore.getState().setConnectionError('SSE connection closed');
			}
		};

		es.addEventListener('open', onOpen);
		es.addEventListener('state', onState);
		es.addEventListener('wake', onWake);
		es.addEventListener('alert', onAlert);
		es.addEventListener('error', onError);

		return () => {
			es.removeEventListener('open', onOpen);
			es.removeEventListener('state', onState);
			es.removeEventListener('wake', onWake);
			es.removeEventListener('alert', onAlert);
			es.removeEventListener('error', onError);
			es.close();
		};
	}, []);
}
