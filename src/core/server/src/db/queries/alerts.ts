import type { Database } from 'bun:sqlite';
import type { Alert } from '@spinwatch/shared';

// Row shape as stored: context is JSON text, timestamps are unix seconds.
type AlertRow = Omit<Alert, 'context'> & { context: string | null };

function parse(row: AlertRow): Alert {
	return { ...row, context: row.context ? (JSON.parse(row.context) as Record<string, unknown>) : null };
}

// Ordering for the panel: active before cleared, unacked before acked, then by
// severity (critical → warn → info), newest first.
const ORDER = `
  ORDER BY
    (cleared_at IS NULL) DESC,
    (acked_at IS NULL) DESC,
    CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END,
    raised_at DESC
`;

// listAlerts returns active alerts by default; pass includeCleared to include the
// resolved history too.
export function listAlerts(db: Database, opts?: { includeCleared?: boolean }): Alert[] {
	const where = opts?.includeCleared ? '' : 'WHERE cleared_at IS NULL';
	const rows = db.prepare(`SELECT * FROM alerts ${where} ${ORDER}`).all() as AlertRow[];
	return rows.map(parse);
}

// alertCounts summarises the active set for the panel header ("N unacked · M total").
// Inline alerts render on their subject, not the panel, so they are not counted.
export function alertCounts(db: Database): { total: number; unacked: number } {
	const row = db
		.prepare(
			"SELECT COUNT(*) AS total, SUM(CASE WHEN acked_at IS NULL THEN 1 ELSE 0 END) AS unacked FROM alerts WHERE cleared_at IS NULL AND surface = 'global'",
		)
		.get() as { total: number; unacked: number | null };
	return { total: row.total, unacked: row.unacked ?? 0 };
}

export function getAlert(db: Database, id: number): Alert | null {
	const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as AlertRow | null;
	return row ? parse(row) : null;
}

export function getAlertByKey(db: Database, key: string): Alert | null {
	const row = db.prepare('SELECT * FROM alerts WHERE key = ?').get(key) as AlertRow | null;
	return row ? parse(row) : null;
}

// activeAlertsForRule returns a rule's currently-active alerts (key + when the
// rule last declared each). The engine diffs these against fresh drafts and
// clears an undeclared alert only once its declaration has gone stale past the
// clear-dwell window (#125).
export function activeAlertsForRule(db: Database, rule: string): { key: string; last_declared_at: number }[] {
	return db
		.prepare(
			'SELECT key, COALESCE(last_declared_at, updated_at) AS last_declared_at FROM alerts WHERE rule = ? AND cleared_at IS NULL',
		)
		.all(rule) as { key: string; last_declared_at: number }[];
}
