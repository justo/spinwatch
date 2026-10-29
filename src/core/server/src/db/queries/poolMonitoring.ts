import type { Database } from 'bun:sqlite';
import type { PoolAccess, PoolMonitoring } from '@spinwatch/shared';
import { listPoolStatus } from './pools';

// Written for each member when its pool is switched off. Not a power state the
// timeline knows, so the disabled span draws as NO DATA — "SpinWatch was not
// watching" — instead of the last real state stretched across it.
export const UNMONITORED_STATE = 'UNMONITORED';

export function disabledPools(db: Database): Set<string> {
	const rows = db.prepare('SELECT pool FROM disabled_pools').all() as { pool: string }[];
	return new Set(rows.map(r => r.pool));
}

function memberCounts(db: Database): Map<string, number> {
	const rows = db
		.prepare("SELECT pool, COUNT(*) AS n FROM pool_memberships WHERE left_at IS NULL AND pool != '' GROUP BY pool")
		.all() as { pool: string; n: number }[];
	return new Map(rows.map(r => [r.pool, r.n]));
}

function poolAccess(db: Database): Map<string, PoolAccess['status']> {
	const row = db.prepare("SELECT value FROM config WHERE key = 'pool_access'").get() as { value: string } | null;
	if (!row) return new Map();
	try {
		const parsed = JSON.parse(row.value) as PoolAccess[];
		return new Map(parsed.map(a => [a.pool, a.status]));
	} catch {
		return new Map();
	}
}

// Every pool any source names: the probe's /pools snapshot covers SSD pools,
// which never register a membership, and a disabled pool stays listed so it can
// be switched back on.
export function listPoolMonitoring(db: Database): PoolMonitoring[] {
	const members = memberCounts(db);
	const disabled = disabledPools(db);
	const access = poolAccess(db);
	const health = new Map(listPoolStatus(db).map(p => [p.name, p.health || null]));
	const names = new Set([...members.keys(), ...disabled, ...health.keys(), ...access.keys()]);
	return [...names]
		.sort((a, b) => a.localeCompare(b))
		.map(pool => {
			const drives = members.get(pool) ?? 0;
			const state = disabled.has(pool) ? 'disabled' : drives > 0 ? 'monitored' : 'flash_only';
			return { pool, state, drives, health: health.get(pool) ?? null, access: access.get(pool) ?? null };
		});
}

// Switching a pool off stamps UNMONITORED on each open member, so the gap is
// recorded as one; switching it back on needs no stamp, since the poll loop
// forgot the drives and records their next reading as a first observation.
export function setPoolMonitored(db: Database, pool: string, monitored: boolean, now: number): void {
	db.transaction(() => {
		if (monitored) {
			db.prepare('DELETE FROM disabled_pools WHERE pool = ?').run(pool);
			return;
		}
		const inserted = db
			.prepare('INSERT OR IGNORE INTO disabled_pools (pool, disabled_at) VALUES (?, ?)')
			.run(pool, now);
		if (inserted.changes === 0) return;
		db.prepare(
			`INSERT INTO disk_states (disk_id, raw_state, tier, recorded_at)
       SELECT disk_id, ?, 'unreadable', ? FROM pool_memberships WHERE pool = ? AND left_at IS NULL`,
		).run(UNMONITORED_STATE, now, pool);
	})();
}
