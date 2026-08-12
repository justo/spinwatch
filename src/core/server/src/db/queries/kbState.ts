import type { Database } from 'bun:sqlite';

// Internal knowledge-base bookkeeping (#78): which KB revision the stored
// identities were last judged against, and when the user last dismissed the
// digest.
//
// Deliberately NOT in `config`, following the precedent `auth_state` sets for
// session material: `config` is returned wholesale by GET /api/config and
// accepts arbitrary keys on PATCH, so anything living there is user-writable.
// That is actively unsafe for the fingerprints — writing the current value back
// makes `needsRematch` permanently false, silently freezing every label at its
// present verdict for all future deploys. This is machinery, not a setting.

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
	for (const [k, v] of Object.entries(entries)) stmt.run(k, v);
}

// Unix seconds of the last digest dismissal; 0 when never dismissed.
export function getDigestSeenAt(db: Database): number {
	const raw = getKbState(db, KB_DIGEST_SEEN_AT);
	const n = raw ? parseInt(raw, 10) : 0;
	return Number.isFinite(n) ? n : 0;
}
