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

// What PATCH /api/config accepts: the Settings form's keys and nothing else.
// Everything the poll loop stamps into `config` is off limits to a client (#491).
// `max` on the interval keys keeps seconds*1000 under setTimeout's 2^31-1 ms ceiling,
// past which Bun fires the timer after 1 ms.
type Rule = { kind: 'int'; min: number; max?: number } | { kind: 'bool' };
const OPERATOR_CONFIG_KEYS: Record<string, Rule> = {
	poll_interval_seconds: { kind: 'int', min: 1, max: 86_400 },
	ping_interval_seconds: { kind: 'int', min: 1, max: 86_400 },
	epc_recheck_hours: { kind: 'int', min: 1 },
	attribution_window_seconds: { kind: 'int', min: 1 },
	attribution_high_threshold_seconds: { kind: 'int', min: 0 },
	continuous_sample_interval_seconds: { kind: 'int', min: 1, max: 86_400 },
	session_gap_seconds: { kind: 'int', min: 1 },
	retention_days: { kind: 'int', min: 0 },
	continuous_retention_days: { kind: 'int', min: 0 },
	platter_io_retention_days: { kind: 'int', min: 0 },
	fatrace_enabled: { kind: 'bool' },
	continuous_attribution_enabled: { kind: 'bool' },
	system_changes_enabled: { kind: 'bool' },
};

// Returns the first problem with a PATCH body, or null when every entry is valid.
export function validateConfigPatch(body: unknown): string | null {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'expected a JSON object';
	for (const [key, value] of Object.entries(body)) {
		if (!Object.hasOwn(OPERATOR_CONFIG_KEYS, key)) return `not a setting: ${key}`;
		const rule = OPERATOR_CONFIG_KEYS[key];
		if (!rule) return `not a setting: ${key}`;
		if (typeof value !== 'string') return `${key}: expected a string`;
		if (rule.kind === 'bool' && value !== 'true' && value !== 'false') return `${key}: expected "true" or "false"`;
		if (
			rule.kind === 'int' &&
			(!/^\d{1,9}$/.test(value) || Number(value) < rule.min || Number(value) > (rule.max ?? Infinity))
		) {
			return `${key}: expected a whole number of at least ${rule.min}${rule.max ? ` and at most ${rule.max}` : ''}`;
		}
	}
	return null;
}

export const MAX_DEVICE_LABEL_LENGTH = 128;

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
