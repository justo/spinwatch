import { useEffect, useState } from 'react';
import { useStore } from '../../store';
import { message } from './changes';

// Pause reads during Save, including when Settings remounts mid-request.
// A late refresh must never replace the result of a write.
export function useSettingSource<T>(read: () => Promise<T>, poll?: (data: T | null) => boolean) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const saving = useStore(s => s.settingsSaving);
	const loaded = data !== null;
	const refresh = poll?.(data) ?? false;
	useEffect(() => {
		if (saving || (loaded && !refresh)) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		async function load() {
			try {
				const result = await read();
				if (cancelled) return;
				setData(result);
				setError(null);
			} catch (e) {
				if (!cancelled) setError(message(e));
			}
			if (!cancelled && refresh) timer = setTimeout(load, 5000);
		}
		if (loaded) timer = setTimeout(load, 5000);
		else void load();
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [read, attempt, saving, loaded, refresh]);

	return {
		data,
		error,
		retry: () => setAttempt(n => n + 1),
		update: (result: T | null) => {
			setData(result);
			setError(null);
		},
	};
}
