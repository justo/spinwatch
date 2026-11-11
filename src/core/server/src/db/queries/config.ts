import type { Database } from 'bun:sqlite';

// Keys only the poll loop writes, refused on PATCH /api/config: the managed
// remedy path (#430) gates on the TrueNAS release, so a client must not set it.
export const PROBE_OWNED_CONFIG_KEYS = new Set(['truenas_version', 'remedy_host_id', 'remedy_host_revision']);

// Never on GET /api/config: the NAS identity the write key is bound to is not a
// secret, but a caller that can read it can stand up a host that claims it (#489).
export const UNSERVED_CONFIG_KEYS = new Set(['remedy_host_id', 'remedy_host_revision']);

export function servedConfig(config: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(config).filter(([key]) => !UNSERVED_CONFIG_KEYS.has(key)));
}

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

export function deleteConfig(db: Database, key: string): void {
	db.query('DELETE FROM config WHERE key = ?').run(key);
}
