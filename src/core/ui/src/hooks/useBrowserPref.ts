import { useCallback, useState } from 'react';

const storageKey = (name: string) => `spinwatch:${name}`;

// `parse` gets null when nothing readable is stored, and must reject values an older build wrote.
export function readPref<T>(name: string, parse: (raw: unknown) => T): T {
	try {
		return parse(JSON.parse(localStorage.getItem(storageKey(name)) ?? 'null'));
	} catch {
		return parse(null);
	}
}

export function writePref(name: string, value: unknown): void {
	try {
		localStorage.setItem(storageKey(name), JSON.stringify(value));
	} catch {
		// storage blocked: the choice still applies until the page is left
	}
}

// Read once per mount, so a change in another tab never moves the view on screen.
export function useBrowserPref<T>(name: string, parse: (raw: unknown) => T): [T, (value: T) => void] {
	const [value, setValue] = useState(() => readPref(name, parse));
	const save = useCallback(
		(next: T) => {
			setValue(next);
			writePref(name, next);
		},
		[name],
	);
	return [value, save];
}
