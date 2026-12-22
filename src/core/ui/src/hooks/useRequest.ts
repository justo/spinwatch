import { useCallback, useEffect, useRef, useState } from 'react';

type Read<T> = (signal: AbortSignal) => Promise<T>;

// A refetch starts when `key`, `interval` or `revision` changes, never because `read` is a new function.
type RequestOptions = { interval?: number; key?: unknown; revision?: number | string };

export function useRequest<T>(read: Read<T>, { interval, key = read, revision }: RequestOptions = {}) {
	const [attempt, setAttempt] = useState(0);
	const [result, setResult] = useState<{ key: unknown; data?: T; error?: string; status?: number; pending: boolean }>();
	const latest = useRef(read);
	useEffect(() => {
		latest.current = read;
	});
	const retry = useCallback(() => setAttempt(n => n + 1), []);

	useEffect(() => {
		const ctrl = new AbortController();
		let pending = false;
		const load = async () => {
			if (pending) return;
			pending = true;
			setResult(prev => ({ ...(prev && prev.key === key ? prev : { key }), pending: true }));
			try {
				const data = await latest.current(ctrl.signal);
				if (!ctrl.signal.aborted) setResult({ key, data, pending: false });
			} catch (error) {
				if (!ctrl.signal.aborted) {
					setResult(prev => ({
						key,
						data: prev && prev.key === key ? prev.data : undefined,
						error: (error instanceof Error ? error.message : String(error)) || 'Request failed.',
						status: (error as { status?: number }).status,
						pending: false,
					}));
				}
			} finally {
				pending = false;
			}
		};
		void load();
		const timer = interval === undefined ? undefined : setInterval(load, interval);
		return () => {
			ctrl.abort();
			clearInterval(timer);
		};
	}, [interval, attempt, key, revision]);

	const current = result && result.key === key ? result : undefined;
	return {
		data: current?.data,
		error: current?.error,
		status: current?.status,
		pending: current?.pending ?? true,
		retry,
	};
}
