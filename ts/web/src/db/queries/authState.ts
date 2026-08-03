import type { Database } from 'bun:sqlite';

const SESSION_SECRET_KEY = 'session_secret';

// Returns the persisted cookie-signing secret, minting one on first call.
// Living in the DB (which sits on the data volume) is what keeps browser
// sessions valid across restarts, image rebuilds and redeploys when no
// AUTH_SECRET is configured. The INSERT is a no-op if another process won the
// race, so both end up on the same secret.
export function getOrCreateSessionSecret(db: Database): string {
	const read = db.prepare('SELECT value FROM auth_state WHERE key=?');
	const existing = read.get(SESSION_SECRET_KEY) as { value: string } | null;
	if (existing?.value) return existing.value;

	const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
	db.prepare('INSERT INTO auth_state (key,value,updated_at) VALUES (?,?,unixepoch()) ON CONFLICT(key) DO NOTHING').run(
		SESSION_SECRET_KEY,
		secret,
	);
	return (read.get(SESSION_SECRET_KEY) as { value: string }).value;
}
