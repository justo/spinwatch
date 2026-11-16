import type { Database } from 'bun:sqlite';

// DB-backed API tokens, managed from the Settings page. A token is a random
// 256-bit secret shown to the user exactly once, at creation; the DB only ever
// holds its SHA-256 hash. Lookups are by hash, so a leaked DB row can't be
// turned back into a working token. See src/auth for how these gate /api/*.

// 'read' is GET only; 'write' adds the other methods, never the session-only
// routes (src/auth/index.ts, `tokenRefusal`).
export type TokenAccess = 'read' | 'write';

export type ApiKey = {
	id: number;
	name: string;
	access: TokenAccess;
	prefix: string; // leading, non-secret slice for display (e.g. "sw_a1b2c3d")
	created_at: number;
	last_used_at: number | null;
};

const TOKEN_PREFIX = 'sw_';
const PREFIX_DISPLAY_LEN = 11; // chars of the token retained for the UI listing

// Hashes a token to the value stored/queried in api_keys.key_hash. SHA-256 is
// sufficient here — tokens are full-entropy random secrets, so there is nothing
// to brute-force and no need for a slow password KDF.
export function hashToken(token: string): string {
	return new Bun.CryptoHasher('sha256').update(token).digest('hex');
}

// Mints a new opaque token: the `sw_` marker plus 32 random bytes, base64url.
export function generateToken(): string {
	const raw = crypto.getRandomValues(new Uint8Array(32));
	return TOKEN_PREFIX + Buffer.from(raw).toString('base64url');
}

const SELECT_COLS = 'id, name, access, prefix, created_at, last_used_at';

// Creates a key and returns both the stored record and the one-time plaintext
// token. The token is never retrievable again after this call.
export function createApiKey(db: Database, name: string, access: TokenAccess = 'read'): { key: ApiKey; token: string } {
	const token = generateToken();
	const prefix = token.slice(0, PREFIX_DISPLAY_LEN);
	const r = db
		.prepare('INSERT INTO api_keys (name, access, prefix, key_hash) VALUES (?, ?, ?, ?)')
		.run(name, access, prefix, hashToken(token));
	const key = db.prepare(`SELECT ${SELECT_COLS} FROM api_keys WHERE id = ?`).get(Number(r.lastInsertRowid)) as ApiKey;
	return { key, token };
}

export function listApiKeys(db: Database): ApiKey[] {
	return db.prepare(`SELECT ${SELECT_COLS} FROM api_keys ORDER BY created_at DESC, id DESC`).all() as ApiKey[];
}

// Deletes a key by id, revoking it immediately. Returns false if no such key.
export function deleteApiKey(db: Database, id: number): boolean {
	return db.prepare('DELETE FROM api_keys WHERE id = ?').run(id).changes > 0;
}

// Resolves a presented token to its principal and access, or null if it matches no
// key. On a hit it stamps last_used_at so the UI can show recent activity. Only
// tokens carrying our marker are hashed/looked up, so unrelated bearer tokens
// (e.g. the static API_TOKEN) short-circuit without a DB round-trip.
export function verifyApiKey(db: Database, token: string): { principal: string; access: TokenAccess } | null {
	if (!token.startsWith(TOKEN_PREFIX)) return null;
	const row = db.prepare('SELECT id, name, access FROM api_keys WHERE key_hash = ?').get(hashToken(token)) as {
		id: number;
		name: string;
		access: TokenAccess;
	} | null;
	if (!row) return null;
	db.prepare('UPDATE api_keys SET last_used_at = unixepoch() WHERE id = ?').run(row.id);
	return { principal: `key:${row.name}`, access: row.access === 'write' ? 'write' : 'read' };
}
