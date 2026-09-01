import type { Database } from 'bun:sqlite';

export function upsertConfig(db: Database, entries: Record<string, string>): void {
	const stmt = db.prepare(
		'INSERT INTO config (key,value,updated_at) VALUES (?,?,unixepoch()) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
	);
	for (const [key, value] of Object.entries(entries)) stmt.run(key, value);
}

// Pool and device changes are handled by the poll loop's registerDisk, not here.
export function updateDeviceLabel(db: Database, id: string | number, label: string): void {
	db.prepare('UPDATE disks SET label=? WHERE id=?').run(label, id);
}
