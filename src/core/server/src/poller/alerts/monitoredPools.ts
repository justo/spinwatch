import type { Database } from 'bun:sqlite';
import type { AlertContext } from './types';
import { getConfig } from '../../db';
import { lastPowerPoll } from '../../db/queries/powerPolls';
import { absenceCutoff, diskAbsenceCutoff, isPresent, parseIntOr } from '../../presence';

// The ZFS pools SpinWatch monitors: those with at least one active rotational
// member, less any the operator switched off in Settings (#143). The probe
// filters /drives to rotational devices, so a pool present in pool_memberships
// is rotational by construction, and an all-flash pool never registers a disk.
//
// Every pool-scoped rule gates on this. Without it, sources that see the whole
// system rather than just monitored drives — the probe's /pools snapshot,
// io_sessions, wake_attributions — leak SSD pools into alerts.
export function monitoredPools(db: Database): Set<string> {
	const rows = db
		.prepare(
			"SELECT DISTINCT pool FROM pool_memberships WHERE left_at IS NULL AND pool != '' AND pool NOT IN (SELECT pool FROM disabled_pools)",
		)
		.all() as { pool: string }[];
	return new Set(rows.map(row => row.pool));
}

// An outage neither removes a drive nor brings back one already absent at the last /drives read.
function lastReportCutoff(db: Database, config: AlertContext['config']): number | null {
	const polledAt = lastPowerPoll(db);
	return polledAt === null ? null : absenceCutoff(parseIntOr(config.poll_interval_seconds, 30), polledAt);
}

// The monitored pools the probe still reports a drive for. An exported pool keeps its open memberships.
export function reportedPools(db: Database): Set<string> {
	const cutoff = lastReportCutoff(db, getConfig(db));
	const lastSeen = db
		.query<{ pool: string; at: number | null }, []>(
			`SELECT pm.pool, MAX(d.last_seen_at) AS at FROM pool_memberships pm JOIN disks d ON d.id = pm.disk_id
			 WHERE pm.left_at IS NULL GROUP BY pm.pool`,
		)
		.all();
	const monitored = monitoredPools(db);
	return new Set(lastSeen.filter(r => monitored.has(r.pool) && isPresent(r.at, cutoff)).map(r => r.pool));
}

type SleepMember = {
	disk_id: number;
	membership_id: number;
	name: string;
	device: string;
	pool: string;
	hdd_standby: string | null;
	last_seen_at: number | null;
};

// Sleep inspection and alerts must agree on which drives can still need a remedy.
export function sleepMemberCutoff(db: Database, config: AlertContext['config'], now: number): number | null {
	return diskAbsenceCutoff(config, now) ?? lastReportCutoff(db, config);
}

export function sleepMembers({ db, config, now }: AlertContext): SleepMember[] {
	const cutoff = sleepMemberCutoff(db, config, now);
	const rows = db
		.query<SleepMember, []>(`
		SELECT d.id AS disk_id, pm.id AS membership_id, COALESCE(d.label, pm.device) AS name,
		       pm.device, pm.pool, d.hdd_standby, d.last_seen_at
		  FROM disks d JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
		 WHERE pm.pool NOT IN (SELECT pool FROM disabled_pools)`)
		.all();
	return rows.filter(d => isPresent(d.last_seen_at, cutoff));
}
