import type { Database } from 'bun:sqlite';

// Runs of platter work and platter quiet per drive (#226). See the row in
// src/core/server/CLAUDE.md.

export type PlatterKind = 'busy' | 'quiet';

export type PlatterSpan = { id: number; kind: PlatterKind; startedAt: number; endedAt: number };

const RETENTION_SECONDS = 3 * 86_400;

// Extends the drive's newest span when this window continues it, else opens one.
// A window that starts after the newest span ended leaves that time unsampled.
export function recordPlatterWindow(db: Database, diskId: number, kind: PlatterKind, from: number, to: number): void {
	const last = db
		.prepare('SELECT id, kind, ended_at FROM platter_spans WHERE disk_id = ? ORDER BY ended_at DESC LIMIT 1')
		.get(diskId) as { id: number; kind: PlatterKind; ended_at: number } | null;
	if (last && last.ended_at >= from) {
		if (to <= last.ended_at) return;
		if (last.kind === kind) {
			db.prepare('UPDATE platter_spans SET ended_at = ? WHERE id = ?').run(to, last.id);
			return;
		}
		from = last.ended_at;
	}
	if (to <= from) return;
	db.prepare('INSERT INTO platter_spans (disk_id, kind, started_at, ended_at) VALUES (?, ?, ?, ?)').run(
		diskId,
		kind,
		from,
		to,
	);
}

// Spans overlapping [from, to], oldest first, unclipped.
export function platterSpans(db: Database, diskId: number, from: number, to: number): PlatterSpan[] {
	return db
		.prepare(
			`SELECT id, kind, started_at AS startedAt, ended_at AS endedAt FROM platter_spans
        WHERE disk_id = ? AND ended_at > ? AND started_at < ? ORDER BY started_at`,
		)
		.all(diskId, from, to) as PlatterSpan[];
}

export function prunePlatterSpans(db: Database, now: number = Math.floor(Date.now() / 1000)): number {
	return Number(db.prepare('DELETE FROM platter_spans WHERE ended_at < ?').run(now - RETENTION_SECONDS).changes);
}
