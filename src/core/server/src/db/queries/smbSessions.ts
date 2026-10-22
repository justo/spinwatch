import type { Database } from 'bun:sqlite';
import { smbAddressIp, type WakeSmbClients } from '@spinwatch/shared';
import type { SmbSession } from '../../poller/probe-client';

export type SmbSample = { sampledAt: number; sessions: SmbSession[] } | { sampledAt: number; error: string };

export function insertWakeSmbSample(db: Database, wakeEventId: number, sample: SmbSample): void {
	db.transaction(() => {
		db.prepare('INSERT OR REPLACE INTO wake_smb_samples (wake_event_id, sampled_at, error) VALUES (?, ?, ?)').run(
			wakeEventId,
			sample.sampledAt,
			'error' in sample ? sample.error : null,
		);
		if ('error' in sample) return;
		const stmt = db.prepare(`
      INSERT OR IGNORE INTO wake_smb_sessions (wake_event_id, session_id, username, machine, addresses)
      VALUES (?, ?, ?, ?, ?)`);
		for (const s of sample.sessions) {
			if (!s.session_id) continue;
			stmt.run(wakeEventId, s.session_id, s.username ?? '', s.machine ?? '', JSON.stringify(s.addresses ?? []));
		}
	})();
}

export function getWakeSmbClients(db: Database, wakeEventId: number | string): WakeSmbClients {
	const sample = db
		.prepare('SELECT sampled_at, error FROM wake_smb_samples WHERE wake_event_id = ?')
		.get(wakeEventId) as { sampled_at: number; error: string | null } | null;
	if (!sample || sample.error !== null) {
		return { sampled: false, sampled_at: sample?.sampled_at ?? null, error: sample?.error ?? null, sessions: [] };
	}
	const rows = db
		.prepare(
			'SELECT session_id, username, machine, addresses FROM wake_smb_sessions WHERE wake_event_id = ? ORDER BY session_id',
		)
		.all(wakeEventId) as { session_id: string; username: string; machine: string; addresses: string }[];
	return {
		sampled: true,
		sampled_at: sample.sampled_at,
		error: null,
		sessions: rows.map(r => {
			const addresses = JSON.parse(r.addresses) as string[];
			return { ...r, addresses, ips: [...new Set(addresses.map(smbAddressIp))] };
		}),
	};
}
