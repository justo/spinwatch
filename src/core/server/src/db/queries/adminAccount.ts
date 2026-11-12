import type { Database } from 'bun:sqlite';

// The single SpinWatch admin (#243). See the `db/queries/adminAccount.ts` row in
// src/core/server/CLAUDE.md for why the environment only seeds it.

export type AdminAccount = {
	username: string;
	passwordHash: string;
	createdAt: number;
	updatedAt: number;
	// Carried in every session cookie; bumping it ends every outstanding session
	// (#492). Kept in `auth_state`, so it outlives AUTH_RESET and a reset: a
	// counter on this row would restart at 0 and revive old cookies.
	sessionGeneration: number;
};

// The message is rendered verbatim in the setup form.
export class AdminAccountError extends Error {}

export const SESSION_GENERATION_KEY = 'session_generation';

const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 1024;
const MAX_USERNAME_LENGTH = 64;

type Row = {
	username: string;
	password_hash: string;
	created_at: number;
	updated_at: number;
	session_generation: string | null;
};

export function getAdminAccount(db: Database): AdminAccount | null {
	const row = db
		.prepare(`SELECT username, password_hash, created_at, updated_at,
			 (SELECT value FROM auth_state WHERE key = '${SESSION_GENERATION_KEY}') AS session_generation
			 FROM admin_account WHERE id = 1`)
		.get() as Row | null;
	if (!row) return null;
	return {
		username: row.username,
		passwordHash: row.password_hash,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		sessionGeneration: Number(row.session_generation ?? 0),
	};
}

export function adminAccountExists(db: Database): boolean {
	return getAdminAccount(db) !== null;
}

export function validateUsername(raw: string): string {
	const username = raw.trim();
	if (!username) throw new AdminAccountError('username is required');
	if (username.length > MAX_USERNAME_LENGTH) {
		throw new AdminAccountError(`username must be ${MAX_USERNAME_LENGTH} characters or fewer`);
	}
	return username;
}

export function validatePassword(password: string): string {
	if (password.length < MIN_PASSWORD_LENGTH) {
		throw new AdminAccountError(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
	}
	// Bun.password.hash is argon2id, which is memory-hard; an unbounded input is
	// a denial-of-service on an unauthenticated endpoint.
	if (password.length > MAX_PASSWORD_LENGTH) {
		throw new AdminAccountError(`password must be ${MAX_PASSWORD_LENGTH} characters or fewer`);
	}
	return password;
}

export async function createAdminAccount(db: Database, username: string, password: string): Promise<AdminAccount> {
	const name = validateUsername(username);
	const hash = await Bun.password.hash(validatePassword(password));
	return insertAdminAccount(db, name, hash);
}

// Refuses rather than overwriting: this backs an unauthenticated endpoint, so
// "create" must never quietly mean "replace".
export function insertAdminAccount(db: Database, username: string, passwordHash: string): AdminAccount {
	const changes = db
		.prepare(
			`INSERT INTO admin_account (id, username, password_hash, created_at, updated_at)
			 VALUES (1, ?, ?, unixepoch(), unixepoch())
			 ON CONFLICT(id) DO NOTHING`,
		)
		.run(validateUsername(username), passwordHash).changes;
	if (changes === 0) throw new AdminAccountError('an admin account already exists');
	const created = getAdminAccount(db);
	if (!created) throw new Error('admin account vanished immediately after write');
	return created;
}

export function deleteAdminAccount(db: Database): boolean {
	endAllSessions(db);
	return db.prepare('DELETE FROM admin_account WHERE id = 1').run().changes > 0;
}

export function endAllSessions(db: Database): void {
	db.prepare(
		`INSERT INTO auth_state (key, value, updated_at) VALUES ('${SESSION_GENERATION_KEY}', '1', unixepoch())
		 ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1, updated_at = unixepoch()`,
	).run();
}

// A new password ends every session, including the one that changed it; the
// route issues that browser a fresh cookie.
export async function changeAdminPassword(db: Database, password: string): Promise<void> {
	const hash = await Bun.password.hash(validatePassword(password));
	db.transaction(() => {
		db.prepare('UPDATE admin_account SET password_hash = ?, updated_at = unixepoch() WHERE id = 1').run(hash);
		endAllSessions(db);
	})();
}
