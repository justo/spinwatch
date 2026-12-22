import type { Database } from 'bun:sqlite';

export function getRequestedTracing(db: Database): boolean {
	const row = db.query('SELECT enabled FROM enhanced_tracing WHERE id = 1').get() as { enabled: number } | null;
	return row?.enabled === 1;
}

export function setRequestedTracing(db: Database, enabled: boolean | null): void {
	if (enabled === null) {
		db.run('DELETE FROM enhanced_tracing WHERE id = 1');
		return;
	}
	db.run(
		`INSERT INTO enhanced_tracing (id, enabled) VALUES (1, ?)
		 ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled`,
		[Number(enabled)],
	);
}
