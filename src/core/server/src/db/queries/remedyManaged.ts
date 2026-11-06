import type { Database } from 'bun:sqlite';
import type { ManagedPlan, RemedyId } from '@spinwatch/shared';

// The entries SpinWatch created for a managed remedy (#430): the only ids its
// undo may delete, and the ids status (#427) judges drift on.
export type RemedyManaged = {
	initIds: number[];
	cronIds: number[];
	plan: ManagedPlan;
	fingerprint: string;
	appliedAt: number;
};

// Tells the status recorder to re-read the tagged entries now rather than at its next 5-minute read.
export const ENTRIES_CHANGED_KEY = 'remedy_entries_changed_at';

type Row = { init_ids: string; cron_ids: string; plan: string; fingerprint: string; applied_at: number };

const ids = (raw: string): number[] => {
	try {
		const v = JSON.parse(raw) as unknown;
		return Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n) && n > 0) : [];
	} catch {
		return [];
	}
};

export function getRemedyManaged(db: Database, id: RemedyId): RemedyManaged | null {
	const row = db
		.query('SELECT init_ids, cron_ids, plan, fingerprint, applied_at FROM remedy_managed WHERE remedy_id = ?')
		.get(id) as Row | null;
	if (!row) return null;
	let plan: ManagedPlan;
	try {
		plan = JSON.parse(row.plan) as ManagedPlan;
	} catch {
		return null;
	}
	return {
		initIds: ids(row.init_ids),
		cronIds: ids(row.cron_ids),
		plan,
		fingerprint: row.fingerprint,
		appliedAt: row.applied_at,
	};
}

export function listRemedyManagedIds(db: Database): Map<RemedyId, { initIds: number[]; cronIds: number[] }> {
	const rows = db.query('SELECT remedy_id, init_ids, cron_ids FROM remedy_managed').all() as (Row & {
		remedy_id: string;
	})[];
	return new Map(rows.map(r => [r.remedy_id as RemedyId, { initIds: ids(r.init_ids), cronIds: ids(r.cron_ids) }]));
}

// No ids left means nothing of ours is on the NAS, so the row goes.
export function recordRemedyManaged(
	db: Database,
	id: RemedyId,
	m: { initIds: number[]; cronIds: number[]; plan: ManagedPlan; fingerprint: string },
	now: number,
): void {
	if (m.initIds.length + m.cronIds.length === 0) {
		db.query('DELETE FROM remedy_managed WHERE remedy_id = ?').run(id);
		return;
	}
	db.query(
		`INSERT INTO remedy_managed (remedy_id, init_ids, cron_ids, plan, fingerprint, applied_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(remedy_id) DO UPDATE SET init_ids = excluded.init_ids, cron_ids = excluded.cron_ids,
       plan = excluded.plan, fingerprint = excluded.fingerprint, applied_at = excluded.applied_at`,
	).run(id, JSON.stringify(m.initIds), JSON.stringify(m.cronIds), JSON.stringify(m.plan), m.fingerprint, now);
}
