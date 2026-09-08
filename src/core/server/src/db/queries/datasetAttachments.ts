import type { Database } from 'bun:sqlite';

// What TrueNAS says uses each dataset (#235) — the registry the knowledge base
// is hand-building one generic entry at a time, except it is maintained by the
// platform and is specific to *this* machine. The KB says what `rclone` is;
// this says the path is the operator's cloud sync task "Offsite nightly".
//
// Rows are time-bounded rather than replaced. A wake attribution names a
// dataset and a time, so "what used this dataset then" stays answerable after
// the operator renames or deletes the task — which is the whole reason history
// is worth keeping. See the `db/queries/datasetAttachments.ts` row in
// src/core/server/CLAUDE.md.

export type DatasetAttachment = {
	dataset: string;
	path: string;
	type: string;
	service: string;
	names: string[];
	first_seen_at: number;
	last_seen_at: number;
	retired_at: number | null;
};

// One dataset's attachments as the probe last reported them.
export type AttachmentSnapshot = {
	dataset: string;
	path: string;
	attachments: { type: string; service?: string; names: string[] }[];
};

type Row = {
	dataset: string;
	path: string;
	type: string;
	service: string;
	names: string;
	first_seen_at: number;
	last_seen_at: number;
	retired_at: number | null;
};

function toAttachment(row: Row): DatasetAttachment {
	let names: string[] = [];
	try {
		const parsed = JSON.parse(row.names);
		if (Array.isArray(parsed)) names = parsed.filter((n): n is string => typeof n === 'string');
	} catch {
		// A malformed row must not take the panel down with it.
	}
	return { ...row, names };
}

// readSnapshots validates the probe's payload, dropping anything malformed. The
// probe is a separate process on a separate release cycle, so this validates
// rather than casts.
export function readSnapshots(raw: unknown): AttachmentSnapshot[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((entry): AttachmentSnapshot[] => {
		if (!entry || typeof entry !== 'object') return [];
		const e = entry as Record<string, unknown>;
		if (typeof e.dataset !== 'string' || e.dataset === '') return [];
		if (!Array.isArray(e.attachments)) return [];
		const attachments = e.attachments.flatMap((a): AttachmentSnapshot['attachments'] => {
			if (!a || typeof a !== 'object') return [];
			const c = a as Record<string, unknown>;
			if (typeof c.type !== 'string' || c.type === '') return [];
			if (!Array.isArray(c.names)) return [];
			const names = c.names.filter((n): n is string => typeof n === 'string' && n !== '');
			// An entry naming nothing says only that a service exists, which is
			// not something worth telling anyone.
			if (names.length === 0) return [];
			return [{ type: c.type, service: typeof c.service === 'string' ? c.service : '', names }];
		});
		if (attachments.length === 0) return [];
		return [{ dataset: e.dataset, path: typeof e.path === 'string' ? e.path : '', attachments }];
	});
}

// The identity of an attachment: the same delegate naming the same things is
// the same attachment, however often it is re-seen. Names are sorted so the
// probe's ordering cannot fork a row.
function namesKey(names: string[]): string {
	return JSON.stringify([...names].sort());
}

// reconcile brings the stored attachments in line with one sweep.
//
// Only a *complete* sweep may be passed: retiring is driven by absence, so a
// partial one would retire everything it did not reach. The probe abandons a
// sweep it cannot finish for exactly this reason.
export function reconcileDatasetAttachments(db: Database, snapshots: AttachmentSnapshot[], nowUnix: number): void {
	const seen = new Set<string>();

	const touch = db.prepare(
		`UPDATE dataset_attachments SET last_seen_at = ?, path = ?
       WHERE dataset = ? AND type = ? AND service = ? AND names = ? AND retired_at IS NULL`,
	);
	const insert = db.prepare(
		`INSERT INTO dataset_attachments (dataset, path, type, service, names, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
	);

	db.transaction(() => {
		for (const snapshot of snapshots) {
			for (const a of snapshot.attachments) {
				const key = namesKey(a.names);
				const service = a.service ?? '';
				seen.add([snapshot.dataset, a.type, service, key].join('\x1f'));
				const touched = touch.run(nowUnix, snapshot.path, snapshot.dataset, a.type, service, key);
				if (touched.changes === 0) {
					insert.run(snapshot.dataset, snapshot.path, a.type, service, key, nowUnix, nowUnix);
				}
			}
		}

		const open = db
			.prepare('SELECT id, dataset, type, service, names FROM dataset_attachments WHERE retired_at IS NULL')
			.all() as { id: number; dataset: string; type: string; service: string; names: string }[];
		const retire = db.prepare('UPDATE dataset_attachments SET retired_at = ? WHERE id = ?');
		for (const row of open) {
			if (seen.has([row.dataset, row.type, row.service, row.names].join('\x1f'))) continue;
			retire.run(nowUnix, row.id);
		}
	})();
}

// retireAllDatasetAttachments closes every open row. The poll loop calls it
// when the probe cannot report attachments at all — a probe predating #235, or
// one whose credential was removed — because leaving them open would keep a
// panel asserting configuration nothing can re-confirm. Retiring rather than
// deleting is the point: the history stays.
export function retireAllDatasetAttachments(db: Database, nowUnix: number): void {
	db.prepare('UPDATE dataset_attachments SET retired_at = ? WHERE retired_at IS NULL').run(nowUnix);
}

// getDatasetAttachments returns the attachments configured on these datasets,
// current ones first. Retired rows are included so a panel about historical
// activity can still name what used the dataset then; the caller decides how to
// present a retired one.
export function getDatasetAttachments(db: Database, datasets: string[]): DatasetAttachment[] {
	if (datasets.length === 0) return [];
	const placeholders = datasets.map(() => '?').join(',');
	const rows = db
		.prepare(
			`SELECT dataset, path, type, service, names, first_seen_at, last_seen_at, retired_at
         FROM dataset_attachments
        WHERE dataset IN (${placeholders})
        ORDER BY retired_at IS NOT NULL, dataset, type, service`,
		)
		.all(...datasets) as Row[];
	return rows.map(toAttachment);
}
