import type { Database } from 'bun:sqlite';
import type { PoolMonitoring } from '@spinwatch/shared';
import { listPoolStatus } from './pools';
import { readPoolAccess } from './daemon';

// Stamped on each member when its pool is switched off. The timeline knows no such
// state, so the span draws as NO DATA rather than the last real state stretched over it.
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

// Every pool any source names: only the /pools snapshot sees SSD pools, and a
// disabled pool stays listed so it can be switched back on.
export function listPoolMonitoring(db: Database): PoolMonitoring[] {
	const members = memberCounts(db);
	const disabled = disabledPools(db);
	const access = new Map((readPoolAccess(db) ?? []).map(a => [a.pool, a.status]));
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

// Switching back on re-dates last_seen_at so the members get drive_vanished's
// grace before their first poll, rather than reading as gone days ago.
export function setPoolMonitored(db: Database, pool: string, monitored: boolean, now: number): void {
	db.transaction(() => {
		if (monitored) {
			const deleted = db.prepare('DELETE FROM disabled_pools WHERE pool = ?').run(pool);
			if (deleted.changes > 0) {
				db.prepare(
					'UPDATE disks SET last_seen_at = ? WHERE id IN (SELECT disk_id FROM pool_memberships WHERE pool = ? AND left_at IS NULL)',
				).run(now, pool);
			}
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
