import type { Database } from 'bun:sqlite';
import type { ProbeSensorFailure } from '@spinwatch/shared';
import { readProbeSensorFailures } from './probeSensors';

export type DaemonStatus = {
	online: boolean;
	last_seen_at: number | null;
	seconds_ago: number | null;
	sensor_failures?: ProbeSensorFailure[];
};

// Poll-loop liveness from daemon_status (table name kept for migration
// compatibility; the row is now stamped by web's in-process heartbeat ticker).
// "online" means the last ping is within 3 ping intervals.
export function getDaemonStatus(db: Database): DaemonStatus {
	const pingRow = db.prepare('SELECT last_ping FROM daemon_status WHERE id=1').get() as {
		last_ping: number;
	} | null;
	const rows = db
		.query<{ key: string; value: string }, []>(`SELECT key, value FROM config WHERE key IN (
      'ping_interval_seconds', 'probe_last_contact', 'poll_interval_seconds', 'probe_sensor_failures'
    )`)
		.all();
	const config = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
	const lastSeenAt = pingRow?.last_ping ?? null;
	const pingInterval = parseInt(config.ping_interval_seconds ?? '5');
	const now = Math.floor(Date.now() / 1000);
	const secondsAgo = lastSeenAt !== null ? now - lastSeenAt : null;
	const online = secondsAgo !== null && secondsAgo < pingInterval * 3;
	return {
		online,
		last_seen_at: lastSeenAt,
		seconds_ago: secondsAgo,
		sensor_failures: readProbeSensorFailures(config, now),
	};
}
