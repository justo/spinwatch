import { useEffect, useState } from 'react';
import type { CaptureHealthEvent } from '@spinwatch/shared';

export const CAPTURE_HEALTH_URL = '/api/debug/capture';
const KEEP = 600;
const RETRY_MS = 5_000;

export type CaptureConnection = 'connecting' | 'open' | 'disconnected';

export type CaptureHealth = Omit<CaptureHealthEvent, 'reset'>;

export function applyHealthEvent(prev: CaptureHealth | null, event: CaptureHealthEvent): CaptureHealth {
	const last = prev?.summaries.at(-1)?.seq ?? 0;
	const summaries =
		event.reset || !prev
			? event.summaries
			: [...prev.summaries, ...event.summaries.filter(s => s.seq > last)].slice(-KEEP);
	const { reset: _reset, ...rest } = event;
	return { ...rest, summaries };
}

// Subscribes to core's capture health stream while mounted; leaving the page closes it.
export function useCaptureHealth(): { health: CaptureHealth | null; connection: CaptureConnection } {
	const [health, setHealth] = useState<CaptureHealth | null>(null);
	const [connection, setConnection] = useState<CaptureConnection>('connecting');

	useEffect(() => {
		let es: EventSource | null = null;
		let retry: ReturnType<typeof setTimeout> | null = null;
		const onHealth = (e: MessageEvent) => {
			const event = JSON.parse(e.data) as CaptureHealthEvent;
			setHealth(prev => applyHealthEvent(prev, event));
		};
		const onOpen = () => setConnection('open');
		const onError = () => {
			if (!es) return;
			if (es.readyState !== EventSource.CLOSED) {
				setConnection('connecting');
				return;
			}
			setConnection('disconnected');
			close();
			retry = setTimeout(connect, RETRY_MS);
		};
		const close = () => {
			if (!es) return;
			es.removeEventListener('health', onHealth as EventListener);
			es.removeEventListener('open', onOpen);
			es.removeEventListener('error', onError);
			es.close();
			es = null;
		};
		const connect = () => {
			es = new EventSource(CAPTURE_HEALTH_URL);
			es.addEventListener('health', onHealth as EventListener);
			es.addEventListener('open', onOpen);
			es.addEventListener('error', onError);
		};
		connect();
		return () => {
			if (retry) clearTimeout(retry);
			close();
		};
	}, []);

	return { health, connection };
}
