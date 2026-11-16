import type { Database } from 'bun:sqlite';
import type { RemedyWriteKeyInfo } from '@spinwatch/shared';

// The SYSTEM_CRON_WRITE key for the managed path (#430): root-equivalent, stored
// recoverably because core lends it to the probe per action. `getRemedyWriteKey`
// is the one reader that sees it, and its only caller is the action sender.

export type RemedyWriteKey = {
	username: string;
	apiKey: string;
	updatedAt: number;
	hostId: string | null;
	// The TrueNAS address it was entered for, and the only one it is lent to (#489).
	address: string | null;
};

export class RemedyWriteKeyError extends Error {}

type Row = { username: string; api_key: string; updated_at: number; host_id: string | null; address: string | null };

export function getRemedyWriteKey(db: Database): RemedyWriteKey | null {
	const row = db
		.query('SELECT username, api_key, updated_at, host_id, address FROM remedy_write_credential WHERE id = 1')
		.get() as Row | null;
	return row
		? {
				username: row.username,
				apiKey: row.api_key,
				updatedAt: row.updated_at,
				hostId: row.host_id,
				address: row.address,
			}
		: null;
}

export function getRemedyWriteKeyInfo(db: Database): RemedyWriteKeyInfo {
	const row = db
		.query(
			`SELECT username, updated_at, address, (SELECT host FROM platform_credential WHERE id = 1) AS host
			 FROM remedy_write_credential WHERE id = 1`,
		)
		.get() as { username: string; updated_at: number; address: string | null; host: string | null } | null;
	if (!row) return { configured: false };
	const info = { configured: true as const, username: row.username, updated_at: row.updated_at };
	return row.address !== null && row.address === row.host ? info : { ...info, paused_for: row.address ?? '' };
}

export function normaliseRemedyWriteKey(input: { username?: unknown; api_key?: unknown }): {
	username: string;
	apiKey: string;
} {
	const username = typeof input.username === 'string' ? input.username.trim() : '';
	const apiKey = typeof input.api_key === 'string' ? input.api_key.trim() : '';
	if (!username || username.length > 64) throw new RemedyWriteKeyError('username is required');
	if (!apiKey || apiKey.length > 512) throw new RemedyWriteKeyError('api_key is required');
	return { username, apiKey };
}

export function saveRemedyWriteKey(
	db: Database,
	key: { username: string; apiKey: string; hostId: string; address: string },
	now: number,
): void {
	db.query(
		`INSERT INTO remedy_write_credential (id, username, api_key, host_id, address, updated_at) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET username = excluded.username, api_key = excluded.api_key, host_id = excluded.host_id, address = excluded.address, updated_at = excluded.updated_at`,
	).run(key.username, key.apiKey, key.hostId, key.address, now);
}

export function deleteRemedyWriteKey(db: Database): boolean {
	return db.query('DELETE FROM remedy_write_credential WHERE id = 1').run().changes > 0;
}
