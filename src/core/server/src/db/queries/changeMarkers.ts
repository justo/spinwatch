import type { Database } from 'bun:sqlite';
import type {
	ChangeMarker,
	ChangeMarkerKind,
	ChangeMarkerScope,
	ChangeMarkerSource,
	NewOperatorMarker,
} from '@spinwatch/shared';
import { upsertConfig } from './config';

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

const BACKEND_NAMES = { fanotify: 'file events', ebpf: 'eBPF' } as const;

// A switch between capture backends, including an eBPF fallback, is a system change:
// cause names and activity measures differ either side of it. An install with power
// history and no stamp predates the stamp, so it captured with file events.
export function recordCaptureBackend(db: Database, backend: keyof typeof BACKEND_NAMES, at: number): void {
	db.transaction(() => {
		const row = db.prepare("SELECT value FROM config WHERE key = 'capture_backend'").get() as { value: string } | null;
		if (row?.value === backend) return;
		const history = row === null && db.prepare('SELECT 1 FROM disk_states LIMIT 1').get() !== null;
		const previous = row?.value ?? (history ? 'fanotify' : null);
		upsertConfig(db, { capture_backend: backend });
		if (previous === null || previous === backend) return;
		recordMarker(db, {
			at,
			kind: 'capture_changed',
			source: 'detected',
			scope: { type: 'system' },
			label: `Activity capture changed to ${BACKEND_NAMES[backend]}`,
			ref: `${backend}:${at}`,
		});
	})();
}

export function lastCaptureChange(db: Database): number | null {
	return (
		db.prepare("SELECT MAX(at) AS at FROM change_markers WHERE kind = 'capture_changed'").get() as { at: number | null }
	).at;
}
