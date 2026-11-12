import type { Database } from 'bun:sqlite';
import { hashToken } from './apiKeys';

// Browser sessions (#492). The cookie carries a random id; only its hash is
// stored, so signing out deletes one row and ends that browser alone.

export type SessionStore = {
	create(expiresAt: number): string;
	exists(id: string): boolean;
	end(id: string): void;
};

export function sessionStore(db: Database): SessionStore {
	return {
		create(expiresAt) {
			db.prepare('DELETE FROM sessions WHERE expires_at < unixepoch()').run();
			const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
			db.prepare('INSERT INTO sessions (id_hash, expires_at) VALUES (?, ?)').run(hashToken(id), expiresAt);
			return id;
		},
		exists(id) {
			return (
				db.prepare('SELECT 1 FROM sessions WHERE id_hash = ? AND expires_at >= unixepoch()').get(hashToken(id)) !== null
			);
		},
		end(id) {
			db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hashToken(id));
		},
	};
}

export function endAllSessions(db: Database): void {
	db.prepare('DELETE FROM sessions').run();
}
