import type { Database } from 'bun:sqlite';
import type { LogLevelName, LogService } from '@spinwatch/shared';
import { parseLogLevel } from '../../log';

// Runtime log levels saved from Settings (#400). Its own table rather than
// `config`: see the `db/queries/logLevels.ts` row in src/core/server/AGENTS.md.

export function getStoredLogLevel(db: Database, service: LogService): LogLevelName | null {
	const row = db.prepare('SELECT level FROM log_levels WHERE service = ?').get(service) as { level: string } | null;
	return row ? parseLogLevel(row.level) : null;
}

// True when a row was removed.
export function clearStoredLogLevel(db: Database, service: LogService): boolean {
	return db.prepare('DELETE FROM log_levels WHERE service = ?').run(service).changes > 0;
}

export function setStoredLogLevel(db: Database, service: LogService, level: LogLevelName): void {
	db.prepare(
		`INSERT INTO log_levels (service, level, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(service) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at`,
	).run(service, level);
}
