import type { Database } from 'bun:sqlite';

// UI settings kept on the server so they follow the operator between browsers
// (#605). Values are opaque JSON: the UI owns their shape and normalises what it
// reads back, so a setting it adds later needs no server change.
export const PREFERENCE_KEYS = ['dashboard'] as const;
export type PreferenceKey = (typeof PREFERENCE_KEYS)[number];
export const MAX_PREFERENCE_BYTES = 16 * 1024;

export const isPreferenceKey = (k: string): k is PreferenceKey => (PREFERENCE_KEYS as readonly string[]).includes(k);

export function getPreference(db: Database, key: PreferenceKey): unknown {
	const row = db.prepare('SELECT value FROM ui_preferences WHERE key = ?').get(key) as { value: string } | null;
	return row ? JSON.parse(row.value) : null;
}

export function setPreference(db: Database, key: PreferenceKey, value: string): void {
	db.prepare(
		`INSERT INTO ui_preferences (key, value, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
	).run(key, value);
}
