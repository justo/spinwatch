import type { Database } from 'bun:sqlite';
import type {
	ChangeMarker,
	ChangeMarkerKind,
	ChangeMarkerScope,
	ChangeMarkerSource,
	NewOperatorMarker,
} from '@spinwatch/shared';

// See the `src/changes/` row in src/core/server/AGENTS.md.

export type MarkerInput = {
	at: number;
	kind: ChangeMarkerKind;
	source: ChangeMarkerSource;
	scope: ChangeMarkerScope;
	label: string;
	detail?: string | null;
	// Makes a recorder idempotent: a second marker with the same kind and ref is ignored.
	ref?: string | null;
};

type Row = {
	id: number;
	at: number;
	kind: ChangeMarkerKind;
	source: ChangeMarkerSource;
	scope: 'system' | 'pool' | 'drive';
	pool: string | null;
	disk_id: number | null;
	label: string;
	detail: string | null;
	created_at: number;
};

const COLUMNS = 'id, at, kind, source, scope, pool, disk_id, label, detail, created_at';

function toMarker(r: Row): ChangeMarker {
	const scope: ChangeMarkerScope =
		r.scope === 'drive'
			? { type: 'drive', disk_id: r.disk_id!, pool: r.pool }
			: r.scope === 'pool'
				? { type: 'pool', pool: r.pool! }
				: { type: 'system' };
	const { pool: _p, disk_id: _d, ...rest } = r;
	return { ...rest, scope };
}

// The id of the new marker, or null when `ref` was already recorded for this kind.
export function recordMarker(db: Database, m: MarkerInput): number | null {
	const pool = m.scope.type === 'system' ? null : m.scope.pool;
	const diskId = m.scope.type === 'drive' ? m.scope.disk_id : null;
	const res = db
		.prepare(
			`INSERT OR IGNORE INTO change_markers (at, kind, source, scope, pool, disk_id, label, detail, ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(m.at, m.kind, m.source, m.scope.type, pool, diskId, m.label, m.detail ?? null, m.ref ?? null);
	return res.changes > 0 ? Number(res.lastInsertRowid) : null;
}

export function listMarkers(db: Database, from: number, to: number): ChangeMarker[] {
	const rows = db
		.prepare(`SELECT ${COLUMNS} FROM change_markers WHERE at >= ? AND at <= ? ORDER BY at, id`)
		.all(from, to) as Row[];
	return rows.map(toMarker);
}

export function getMarker(db: Database, id: number): ChangeMarker | null {
	const row = db.prepare(`SELECT ${COLUMNS} FROM change_markers WHERE id = ?`).get(id) as Row | null;
	return row ? toMarker(row) : null;
}

export function recordAppVersion(db: Database, version: string | undefined, at = Math.floor(Date.now() / 1000)) {
	const current = version?.trim();
	if (!current || current === '0.0.0-dev') return;
	db.transaction(() => {
		const previous = db.prepare('SELECT version FROM app_version_state WHERE id = 1').get() as {
			version: string;
		} | null;
		if (previous?.version === current) return;
		if (previous) {
			recordMarker(db, {
				at,
				kind: 'app_version_changed',
				source: 'detected',
				scope: { type: 'system' },
				label: `SpinWatch ${previous.version} → ${current}`,
			});
		}
		db.prepare(
			'INSERT INTO app_version_state (id, version) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version',
		).run(current);
	}).immediate();
}

// Only an operator's own marker can be removed; a detected one is a record of the system.
export function deleteOperatorMarker(db: Database, id: number): 'deleted' | 'not_found' | 'not_operator' {
	const row = db.prepare('SELECT source FROM change_markers WHERE id = ?').get(id) as { source: string } | null;
	if (!row) return 'not_found';
	if (row.source !== 'operator') return 'not_operator';
	db.prepare('DELETE FROM change_markers WHERE id = ?').run(id);
	return 'deleted';
}

// Resolves an operator's scope against what SpinWatch knows; null for an unknown pool or drive.
export function operatorScope(db: Database, scope: NewOperatorMarker['scope']): ChangeMarkerScope | null {
	if (scope.type === 'system') return { type: 'system' };
	if (scope.type === 'pool') {
		const known = db.prepare("SELECT 1 FROM pool_memberships WHERE pool = ? AND pool != '' LIMIT 1").get(scope.pool);
		return known ? { type: 'pool', pool: scope.pool } : null;
	}
	const disk = db.prepare('SELECT id FROM disks WHERE id = ?').get(scope.disk_id) as { id: number } | null;
	if (!disk) return null;
	const pm = db
		.prepare("SELECT NULLIF(pool, '') AS pool FROM pool_memberships WHERE disk_id = ? ORDER BY joined_at DESC LIMIT 1")
		.get(disk.id) as { pool: string | null } | null;
	return { type: 'drive', disk_id: disk.id, pool: pm?.pool ?? null };
}

export function standbyMarkerLabel(from: string | null, to: string): string {
	const label = (v: string) => (v === 'ALWAYS ON' ? 'Always On' : /^\d+$/.test(v) ? `${v} min` : v);
	return from === null ? `HDD Standby changed to ${label(to)}` : `HDD Standby ${label(from)} → ${label(to)}`;
}

// The HDD Standby change registerDisk just stamped (#417). A first report is not a change.
export function recordStandbyChange(
	db: Database,
	diskId: number,
	at: number,
	from: string | null,
	to: string,
	pool: string | null,
) {
	if (from === null) return;
	recordMarker(db, {
		at,
		kind: 'hdd_standby_changed',
		source: 'detected',
		scope: { type: 'drive', disk_id: diskId, pool },
		label: standbyMarkerLabel(from, to),
		ref: `${diskId}:${at}`,
	});
}
