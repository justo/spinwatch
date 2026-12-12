import type { Database } from 'bun:sqlite';
import type { PoolMonitoring } from '@spinwatch/shared';
import { listPoolStatus } from './pools';

// Stamped on each member when its pool is switched off. The timeline knows no such
// state, so the span draws as NO DATA rather than the last real state stretched over it.
export const UNMONITORED_STATE = 'UNMONITORED';

export function disabledPools(db: Database): Set<string> {
	const rows = db.prepare('SELECT pool FROM disabled_pools').all() as { pool: string }[];
	return new Set(rows.map(r => r.pool));
}

export function poolCaptureStart(db: Database, pool: string): number {
	return db
		.query<{ start: number }, [string]>(
			`SELECT MAX(
		       COALESCE((SELECT MIN(joined_at) FROM pool_memberships WHERE pool = ?1 AND left_at IS NULL), 0),
		       COALESCE((SELECT resumed_at FROM capture_pool_resumes WHERE pool = ?1), 0)
		     ) AS start`,
		)
		.get(pool)!.start;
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
	const health = new Map(listPoolStatus(db).map(p => [p.name, p.health || null]));
	const names = new Set([...members.keys(), ...disabled, ...health.keys()]);
	return [...names]
		.sort((a, b) => a.localeCompare(b))
		.map(pool => {
			const drives = members.get(pool) ?? 0;
			const state = disabled.has(pool) ? 'disabled' : drives > 0 ? 'monitored' : 'flash_only';
			return { pool, state, drives, health: health.get(pool) ?? null };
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
					'INSERT INTO capture_pool_resumes (pool, resumed_at) VALUES (?, ?) ON CONFLICT (pool) DO UPDATE SET resumed_at = excluded.resumed_at',
				).run(pool, now);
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
