import type { Database } from 'bun:sqlite';

// Internal knowledge-base bookkeeping (#78). Machinery, not a setting, so
// deliberately NOT in `config` — that table is returned wholesale by GET
// /api/config and takes arbitrary keys on PATCH, and writing a fingerprint back
// would make `needsRematch` permanently false, freezing every label at its
// present verdict for all future deploys. Same precedent as `auth_state`.

export const KB_SIGNATURE_FINGERPRINT = 'signature_fingerprint';
export const KB_CONTENT_FINGERPRINT = 'content_fingerprint';
export const KB_DIGEST_SEEN_AT = 'digest_seen_at';

export function getKbState(db: Database, key: string): string | null {
	const row = db.prepare('SELECT value FROM kb_state WHERE key = ?').get(key) as { value: string } | null;
	return row?.value ?? null;
}

export function setKbState(db: Database, entries: Record<string, string>): void {
	const stmt = db.prepare(
		`INSERT INTO kb_state (key, value, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
	);
	for (const [key, value] of Object.entries(entries)) stmt.run(key, value);
}

// Unix seconds of the last digest dismissal; 0 when never dismissed.
export function getDigestSeenAt(db: Database): number {
	const raw = getKbState(db, KB_DIGEST_SEEN_AT);
	const seenAt = raw ? parseInt(raw, 10) : 0;
	return Number.isFinite(seenAt) ? seenAt : 0;
}
