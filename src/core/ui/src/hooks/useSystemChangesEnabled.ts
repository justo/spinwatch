import { useEffect, useSyncExternalStore } from 'react';
import { systemChangesEnabled } from '@spinwatch/shared';
import { api } from '../api';

// The Settings kill switch, shared by the nav and the page so a save hides both at once.
let enabled: boolean | null = null;
let loading = false;
const listeners = new Set<() => void>();

export function setSystemChangesEnabled(value: boolean): void {
	enabled = value;
	for (const l of listeners) l();
}

function subscribe(l: () => void) {
	listeners.add(l);
	return () => listeners.delete(l);
}

function load() {
	if (loading) return;
	loading = true;
	api
		.getConfig()
		.then(cfg => setSystemChangesEnabled(systemChangesEnabled(cfg)))
		// The switch defaults on, so an unreadable config shows the section rather than hiding it until a reload.
		.catch(() => setSystemChangesEnabled(true))
		.finally(() => {
			loading = false;
		});
}

// Null until the config has been read once; callers render nothing for it.
export function useSystemChangesEnabled(): boolean | null {
	const value = useSyncExternalStore(subscribe, () => enabled);
	useEffect(() => {
		if (enabled === null) load();
	}, []);
	return value;
}

export function resetSystemChangesEnabledForTests(): void {
	enabled = null;
	loading = false;
	listeners.clear();
}

export function systemChangesEnabledForTests(): boolean | null {
	return enabled;
}
