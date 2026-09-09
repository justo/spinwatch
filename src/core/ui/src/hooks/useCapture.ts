import { useEffect, useState } from 'react';
import { api } from '../api';
import type { CaptureStatus } from '../api';

// Polls faster than the other status hooks: the script heartbeats every 10s, so
// a 30s poll would show a healthy capture as stale.
export function useCapture(pollMs = 10_000): CaptureStatus | null {
	const [status, setStatus] = useState<CaptureStatus | null>(null);

	useEffect(() => {
		let active = true;
		const check = () =>
			api
				.getCapture()
				.then(s => {
					if (active) setStatus(s);
				})
				.catch(() => {
					if (active) setStatus(null);
				});
		check();
		const id = setInterval(check, pollMs);
		return () => {
			active = false;
			clearInterval(id);
		};
	}, [pollMs]);

	return status;
}
