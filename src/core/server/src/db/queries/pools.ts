import type { Database } from 'bun:sqlite';

// One pool's ZFS state as the browser sees it.
export type PoolStatusRow = {
	name: string;
	health: string;
	/** zpool's `status:` paragraph — its explanation when something is wrong. */
	status_text: string;
	/** The trailing `errors:` line ("No known data errors"). */
	errors_text: string;
};

// listPoolStatus reads the snapshot the poll loop stamps into `pool_status`,
// oldest contract first: a missing or malformed key yields an empty list rather
// than an error, because "the probe has not answered yet" is a normal state on a
// fresh install and not something to fail a page render over.
export function listPoolStatus(db: Database): PoolStatusRow[] {
	const row = db.prepare("SELECT value FROM config WHERE key = 'pool_status'").get() as { value: string } | null;
	if (!row) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.value);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== 'object') return [];
	const out: PoolStatusRow[] = [];
	for (const [name, v] of Object.entries(parsed as Record<string, unknown>)) {
		const rec = (v ?? {}) as Record<string, unknown>;
		out.push({
			name,
			health: typeof rec.health === 'string' ? rec.health : '',
			status_text: typeof rec.status_text === 'string' ? rec.status_text : '',
			errors_text: typeof rec.errors_text === 'string' ? rec.errors_text : '',
		});
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}
