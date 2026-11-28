import type { Database } from 'bun:sqlite';
import type { PoolAccess, ProbeSensorFailure } from '@spinwatch/shared';
import { readProbeSensorFailures } from './probeSensors';

export type DaemonStatus = {
	online: boolean;
	last_seen_at: number | null;
	seconds_ago: number | null;
	// undefined = daemon hasn't reported yet; null = disabled; string[] = enabled
	fatrace_paths: string[] | null | undefined;
	// undefined = the probe has not reported which datasets it was given (#249)
	pool_access: PoolAccess[] | undefined;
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
      'ping_interval_seconds', 'daemon_fatrace_paths', 'probe_last_contact', 'poll_interval_seconds', 'probe_sensor_failures'
    )`)
		.all();
	const config = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
	const lastSeenAt = pingRow?.last_ping ?? null;
	const pingInterval = parseInt(config.ping_interval_seconds ?? '5');
	const now = Math.floor(Date.now() / 1000);
	const secondsAgo = lastSeenAt !== null ? now - lastSeenAt : null;
	const online = secondsAgo !== null && secondsAgo < pingInterval * 3;
	const fatrace_paths: string[] | null | undefined =
		config.daemon_fatrace_paths === undefined ? undefined : JSON.parse(config.daemon_fatrace_paths);
	return {
		online,
		last_seen_at: lastSeenAt,
		seconds_ago: secondsAgo,
		fatrace_paths,
		pool_access: readPoolAccess(db),
		sensor_failures: readProbeSensorFailures(config, now),
	};
}

export function readPoolAccess(db: Database): PoolAccess[] | undefined {
	const row = db.prepare("SELECT value FROM config WHERE key='pool_access'").get() as { value: string } | null;
	return row ? JSON.parse(row.value) : undefined;
}
