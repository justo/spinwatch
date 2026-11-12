import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Keeping a deleted credential's bytes out of the data volume (#497).

// Credential tables a copy of the database must not carry: the TrueNAS keys,
// the signing secret, the admin hash, API-key hashes, the managed-remedy record.
export const CREDENTIAL_TABLES = [
	'auth_state',
	'admin_account',
	'api_keys',
	'platform_credential',
	'remedy_write_credential',
	'remedy_managed',
];

export function backupDir(db: Database): string | null {
	const file = db.filename;
	if (!file || file === ':memory:') return null;
	return join(dirname(file), 'backups');
}

// Empties the credential tables of a copy and vacuums it, so the rows leave no
// bytes in free pages. Returns whether anything was removed.
export function stripCredentials(path: string, always = false): boolean {
	const copy = new Database(path);
	try {
		const present = new Set(
			(copy.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name),
		);
		let removed = 0;
		for (const t of CREDENTIAL_TABLES) if (present.has(t)) removed += copy.run(`DELETE FROM ${t}`).changes;
		if (removed > 0 || always) copy.run('VACUUM');
		return removed > 0;
	} finally {
		copy.close();
	}
}

// Safety backups made before #497 are whole copies; this brings them in line.
export function scrubBackups(db: Database): number {
	const dir = backupDir(db);
	if (!dir || !existsSync(dir)) return 0;
	let scrubbed = 0;
	for (const f of readdirSync(dir)) {
		if (!f.startsWith('spinwatch-') || !f.endsWith('.db')) continue;
		if (stripCredentials(join(dir, f))) scrubbed++;
	}
	return scrubbed;
}

// After a credential is deleted or replaced: secure_delete (set in openDb) has
// zeroed the row in its page, and a truncating checkpoint drops the WAL frames
// that still held it. Then the backups.
export function forgetCredential(db: Database): void {
	if (backupDir(db) === null) return;
	db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
	scrubBackups(db);
}

// Files created before the umask was set kept the process default (0644).
export function tightenDataFiles(db: Database): void {
	const file = db.filename;
	if (!file || file === ':memory:') return;
	const backups = backupDir(db);
	const paths = [file, `${file}-wal`, `${file}-shm`];
	if (backups && existsSync(backups)) {
		for (const f of readdirSync(backups)) if (f.endsWith('.db')) paths.push(join(backups, f));
		paths.push(backups);
	}
	for (const p of paths) {
		if (!existsSync(p)) continue;
		try {
			chmodSync(p, p === backups ? 0o700 : 0o600);
		} catch {
			// Not ours to change (a bind mount owned by someone else); the umask still covers new files.
		}
	}
}
