import { chmodSync, closeSync, existsSync, fchmodSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function prepareDatabaseFile(path: string): void {
	if (path === ':memory:') return;
	const fd = openSync(path, 'a', 0o600);
	try {
		fchmodSync(fd, 0o600);
	} finally {
		closeSync(fd);
	}
	// SQLite inherits the database's mode for new sidecars; tighten older ones too.
	for (const suffix of ['-wal', '-shm']) {
		const sidecar = `${path}${suffix}`;
		if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
	}
}

export function restrictBackupDirectory(path: string): void {
	if (path === ':memory:') return;
	const backups = join(dirname(path), 'backups');
	if (existsSync(backups)) chmodSync(backups, 0o700);
}
