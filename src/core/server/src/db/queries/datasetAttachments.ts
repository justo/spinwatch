import type { Database } from 'bun:sqlite';
import { upsertConfig } from './config';

// What TrueNAS says uses each dataset (#235). Rows are time-bounded rather than
// replaced, so a wake from before a rename still resolves to what was
// configured then. See the row in src/core/server/AGENTS.md.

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

export type AttachmentSnapshot = {
	dataset: string;
	path: string;
	attachments: { type: string; service?: string; names: string[] }[];
};

// What the probe found, and what it looked at. The second is not derivable from
// the first: a dataset with nothing configured against it and a dataset whose
// pool is exported both yield no snapshot, and only the first should retire.
export type AttachmentSweep = {
	snapshots: AttachmentSnapshot[];
	swept: string[];
	// When the probe swept; null from a probe too old to say.
	sweptAt?: number | null;
	// The probe is holding its next sweep back until every hard drive is awake.
	waiting?: boolean;
};

// The probe re-sweeps every 10 minutes (its DefaultTTL) while every hard drive is
// awake. Unless it says it is waiting for them, twice that is a failing sweep.
export const ATTACHMENTS_STALE_SECONDS = 2 * 600;

// The probe's 503 bodies before its first sweep has finished, neither a failure:
// still running, and held back until every hard drive is awake.
export const ATTACHMENTS_PENDING = 'attachments sweep pending';
export const ATTACHMENTS_WAITING = 'attachments sweep waiting for drives';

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

// The probe is a separate process on its own release cycle, so this validates
// rather than casts.
export function readSweep(raw: unknown): AttachmentSweep {
	if (!raw || typeof raw !== 'object') return { snapshots: [], swept: [], sweptAt: null, waiting: false };
	const payload = raw as Record<string, unknown>;
	const snapshots = readSnapshots(payload.datasets);
	// A probe that does not report its coverage can only be taken at its word
	// about what it found, which is the pre-#235-review behaviour: retire against
	// the datasets it named and nothing else.
	const swept = Array.isArray(payload.swept)
		? payload.swept.filter((d): d is string => typeof d === 'string' && d !== '')
		: snapshots.map(s => s.dataset);
	const sweptAt = typeof payload.swept_at === 'number' && payload.swept_at > 0 ? payload.swept_at : null;
	const waiting = payload.waiting === true;
	return { snapshots, swept: [...new Set([...swept, ...snapshots.map(s => s.dataset)])], sweptAt, waiting };
}

function readSnapshots(raw: unknown): AttachmentSnapshot[] {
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
			// "The service exists but uses nothing here" is not configuration.
			if (names.length === 0) return [];
			return [{ type: c.type, service: typeof c.service === 'string' ? c.service : '', names }];
		});
		if (attachments.length === 0) return [];
		return [{ dataset: e.dataset, path: typeof e.path === 'string' ? e.path : '', attachments }];
	});
}

// Sorted, so the probe's ordering cannot fork a row.
function namesKey(names: string[]): string {
	return JSON.stringify([...names].sort());
}

// Retiring is driven by absence, bounded to `swept`: a dataset missing from it
// was not answered for (exported, unmounted, or its call failed) and keeps its rows.
export function reconcileDatasetAttachments(db: Database, sweep: AttachmentSweep, nowUnix: number): void {
	const seen = new Set<string>();
	const covered = new Set(sweep.swept);

	const touch = db.prepare(
		`UPDATE dataset_attachments SET last_seen_at = ?, path = ?
       WHERE dataset = ? AND type = ? AND service = ? AND names = ? AND retired_at IS NULL`,
	);
	const insert = db.prepare(
		`INSERT INTO dataset_attachments (dataset, path, type, service, names, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
	);

	db.transaction(() => {
		for (const snapshot of sweep.snapshots) {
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
			if (!covered.has(row.dataset)) continue;
			if (seen.has([row.dataset, row.type, row.service, row.names].join('\x1f'))) continue;
			retire.run(nowUnix, row.id);
		}
	})();
}

// Whether the stored rows were ever confirmed (#401): without it a pool whose
// attachments could not be read is indistinguishable from one with none.
export type AttachmentSync = {
	ok_at: number | null;
	swept: string[];
	failed_at: number | null;
	error: string | null;
	waiting: boolean;
};

const SYNC_KEY = 'attachments_sync';

export function readAttachmentSync(raw: string | undefined): AttachmentSync | null {
	if (!raw) return null;
	try {
		const v = JSON.parse(raw) as Record<string, unknown>;
		if (!v || typeof v !== 'object') return null;
		return {
			ok_at: typeof v.ok_at === 'number' ? v.ok_at : null,
			swept: Array.isArray(v.swept) ? v.swept.filter((d): d is string => typeof d === 'string') : [],
			failed_at: typeof v.failed_at === 'number' ? v.failed_at : null,
			error: typeof v.error === 'string' ? v.error : null,
			waiting: v.waiting === true,
		};
	} catch {
		return null;
	}
}

function currentSync(db: Database): AttachmentSync | null {
	const row = db.prepare('SELECT value FROM config WHERE key = ?').get(SYNC_KEY) as { value: string } | null;
	return readAttachmentSync(row?.value);
}

export function stampAttachmentSweep(db: Database, sweep: { at: number; swept: string[]; waiting?: boolean }): void {
	const sync: AttachmentSync = {
		ok_at: sweep.at,
		swept: [...sweep.swept].sort(),
		failed_at: null,
		error: null,
		waiting: sweep.waiting ?? false,
	};
	upsertConfig(db, { [SYNC_KEY]: JSON.stringify(sync) });
}

// The probe has read nothing since it started; what an earlier one read still stands.
export function stampAttachmentsWaiting(db: Database): void {
	const last = currentSync(db) ?? { ok_at: null, swept: [] };
	const sync: AttachmentSync = { ...last, failed_at: null, error: null, waiting: true };
	upsertConfig(db, { [SYNC_KEY]: JSON.stringify(sync) });
}

// A structural failure (no such route) also forgets the last good sweep, as
// retireAllDatasetAttachments forgets the rows; a transient one keeps it.
export function stampAttachmentFailure(
	db: Database,
	failure: { at: number; error: string },
	structural: boolean,
): void {
	const prev = structural ? null : currentSync(db);
	const sync: AttachmentSync = {
		ok_at: prev?.ok_at ?? null,
		swept: prev?.swept ?? [],
		failed_at: failure.at,
		error: failure.error,
		waiting: false,
	};
	upsertConfig(db, { [SYNC_KEY]: JSON.stringify(sync) });
}

// For a probe that cannot report at all: leaving rows open would keep the registry
// asserting configuration nothing can re-confirm. Retired, not deleted.
export function retireAllDatasetAttachments(db: Database, nowUnix: number): void {
	db.prepare('UPDATE dataset_attachments SET retired_at = ? WHERE retired_at IS NULL').run(nowUnix);
}

// Current first, retired rows included.
export function getDatasetAttachments(db: Database, datasets: string[]): DatasetAttachment[] {
	if (datasets.length === 0) return [];
	const placeholders = datasets.map(() => '?').join(',');
	const rows = db
		.prepare(
			`SELECT dataset, path, type, service, names, first_seen_at, last_seen_at, retired_at
         FROM dataset_attachments
        WHERE dataset IN (${placeholders})
        ORDER BY retired_at IS NOT NULL, dataset, type, service, last_seen_at DESC`,
		)
		.all(...datasets) as Row[];
	return rows.map(toAttachment);
}
