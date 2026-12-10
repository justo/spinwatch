import type { Database } from 'bun:sqlite';
import type { ChangeComparison, ChangeMarker, ComparisonSubject } from '@spinwatch/shared';
import { getMarker, listMarkers } from '../db/queries/changeMarkers';
import { tierHistory } from '../db/queries/disks';
import { powerPollSpans } from '../db/queries/powerPolls';
import { monitoredPools } from '../poller/alerts/monitoredPools';
import { daemonSessionIntervals } from '../poller/alerts/rules/poolStoppedSleeping';
import { readConfig } from '../poller/loop/config';
import {
	compareSubject,
	DAY,
	DEFAULT_WINDOW_SECONDS,
	type Interval,
	type MemberHistory,
	neighbours,
	planWindows,
	type WakeRecord,
} from './comparison';

const FOREVER = Number.MAX_SAFE_INTEGER;
export const MAX_WINDOW_SECONDS = 30 * DAY;

// Power-poll spans (#409) where they exist; daemon_sessions before the first one,
// which is all an install upgraded from before #409 has.
export function observedCoverage(
	db: Database,
	from: number,
	to: number,
): { intervals: Interval[]; source: ChangeComparison['coverage'] } {
	const first = (db.prepare('SELECT MIN(started_at) AS t FROM power_poll_spans').get() as { t: number | null }).t;
	const spans = powerPollSpans(db, from, to).map(s => ({ from: Math.max(s.from, from), to: Math.min(s.to, to) }));
	const fallbackEnd = first === null ? to : Math.min(to, first);
	const daemon = fallbackEnd > from ? daemonSessionIntervals(db, from, fallbackEnd) : [];
	const usable = spans.filter(s => s.to > s.from);
	const source =
		usable.length > 0 && daemon.length > 0
			? 'mixed'
			: usable.length > 0
				? 'power_poll'
				: daemon.length > 0
					? 'daemon_sessions'
					: 'none';
	return { intervals: [...daemon, ...usable], source };
}

function earliestCoverage(db: Database): number | null {
	const row = db
		.prepare(
			`SELECT MIN(t) AS t FROM (SELECT MIN(started_at) AS t FROM power_poll_spans
                                UNION ALL SELECT MIN(started_at) FROM daemon_sessions)`,
		)
		.get() as { t: number | null };
	return row.t;
}

type Drive = { diskId: number; name: string; pool: string | null };

function drivesOf(db: Database, pool: string | null, diskId: number | null): Drive[] {
	const rows = db
		.prepare(
			`SELECT d.id AS diskId, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, NULLIF(pm.pool, '') AS pool
         FROM disks d
         LEFT JOIN pool_memberships pm ON pm.id = (
           SELECT id FROM pool_memberships WHERE disk_id = d.id ORDER BY left_at IS NULL DESC, joined_at DESC LIMIT 1)
        WHERE (?1 IS NULL OR d.id IN (SELECT disk_id FROM pool_memberships WHERE pool = ?1))
          AND (?2 IS NULL OR d.id = ?2)
        ORDER BY name`,
		)
		.all(pool, diskId) as Drive[];
	return rows;
}

function membership(db: Database, pool: string, diskId: number): Interval[] {
	return (
		db
			.prepare(
				'SELECT joined_at AS "from", COALESCE(left_at, ?) AS "to" FROM pool_memberships WHERE pool = ? AND disk_id = ?',
			)
			.all(FOREVER, pool, diskId) as Interval[]
	).sort((a, b) => a.from - b.from);
}

// A drive marker compares its pool, with every member, and the drive alone; a pool or
// system marker compares each pool and each of its drives.
function subjectsFor(db: Database, m: ChangeMarker): { pools: Map<string, Drive[]>; focus: Drive[] } {
	const members = (pool: string) => drivesOf(db, pool, null).map(d => ({ ...d, pool }));
	if (m.scope.type === 'drive') {
		const pool = m.scope.pool;
		const focus = drivesOf(db, null, m.scope.disk_id).map(d => ({ ...d, pool }));
		return { pools: new Map(pool ? [[pool, members(pool)]] : []), focus };
	}
	const names = m.scope.type === 'pool' ? [m.scope.pool] : [...monitoredPools(db)].sort();
	const pools = new Map(names.map(p => [p, members(p)]));
	return { pools, focus: [...pools.values()].flat() };
}

function loadWakes(db: Database, from: number, to: number): WakeRecord[] {
	const rows = db
		.prepare(
			`SELECT we.woken_at AS at, we.pool AS pool,
              (SELECT GROUP_CONCAT(disk_id) FROM wake_event_disks WHERE wake_event_id = we.id) AS disks,
              wa.process_name AS process, wa.source AS source, we.attribution_status AS status
         FROM wake_events we
         LEFT JOIN wake_attributions wa ON wa.id = (
           SELECT id FROM wake_attributions WHERE wake_event_id = we.id AND is_primary = 1 ORDER BY id LIMIT 1)
        WHERE we.woken_at >= ? AND we.woken_at < ?
        ORDER BY we.woken_at`,
		)
		.all(from, to) as {
		at: number;
		pool: string;
		disks: string | null;
		process: string | null;
		source: string | null;
		status: string | null;
	}[];
	return rows.map(r => ({
		at: r.at,
		pool: r.pool,
		diskIds: r.disks ? r.disks.split(',').map(Number) : [],
		process: r.process,
		source: r.source,
		status: r.status,
	}));
}

// The oldest instant every drive in scope has a reading for, and retention has kept.
function earliestData(db: Database, drives: Drive[], now: number): number | null {
	const { retentionDays } = readConfig(db);
	let earliest = earliestCoverage(db);
	if (earliest === null) return null;
	if (retentionDays > 0) earliest = Math.max(earliest, now - retentionDays * DAY);
	const first = db.prepare('SELECT MIN(recorded_at) AS t FROM disk_states WHERE disk_id = ?');
	for (const d of drives) {
		const t = (first.get(d.diskId) as { t: number | null }).t;
		if (t === null) return null;
		earliest = Math.max(earliest, t);
	}
	return earliest;
}

export function compareAroundMarker(
	db: Database,
	markerId: number,
	opts: { now?: number; requestedSeconds?: number } = {},
): ChangeComparison | null {
	const marker = getMarker(db, markerId);
	if (!marker) return null;
	const now = opts.now ?? Math.floor(Date.now() / 1000);
	const requested = Math.min(Math.max(opts.requestedSeconds ?? DEFAULT_WINDOW_SECONDS, 3600), MAX_WINDOW_SECONDS);
	const { pools, focus } = subjectsFor(db, marker);
	const drives = [...new Map([...[...pools.values()].flat(), ...focus].map(d => [d.diskId, d])).values()];

	const others = listMarkers(db, 0, FOREVER).filter(o => o.id !== marker.id);
	const { prev, next } = neighbours(marker.at, marker.scope, others);
	// A drive that joined after the marker has no "before" and should not shrink everyone's window.
	const memberAt = db.prepare(
		'SELECT 1 FROM pool_memberships WHERE disk_id = ? AND joined_at <= ?2 AND (left_at IS NULL OR left_at > ?2)',
	);
	const settled = drives.filter(
		d => memberAt.get(d.diskId, marker.at) || (marker.scope.type === 'drive' && marker.scope.disk_id === d.diskId),
	);
	const earliest = earliestData(db, settled, now);
	const plan = planWindows({ at: marker.at, now, requested, earliest, prev, next });
	const base = {
		marker,
		window_seconds: plan.seconds,
		requested_seconds: requested,
		limited_by: plan.limitedBy,
		short: plan.seconds > 0 && plan.seconds < DAY,
	};
	if (plan.seconds === 0) return { ...base, coverage: 'none', subjects: [] };

	const range = { from: marker.at - plan.seconds, to: marker.at + plan.seconds };
	const captureChanged = [marker, ...others].some(
		m => m.kind === 'capture_changed' && m.at > range.from && m.at < range.to,
	);
	const coverage = observedCoverage(db, range.from, range.to);
	const wakes = loadWakes(db, range.from, range.to);
	const states = new Map(drives.map(d => [d.diskId, tierHistory(db, d.diskId, range.from, range.to)]));
	const alone = (d: Drive): MemberHistory[] => [
		{ diskId: d.diskId, states: states.get(d.diskId)!, member: [{ from: range.from, to: FOREVER }] },
	];
	const compare = (subject: Pick<ComparisonSubject, 'kind' | 'pool' | 'disk_id' | 'name'>, members: MemberHistory[]) =>
		compareSubject({
			subject,
			at: marker.at,
			seconds: plan.seconds,
			covered: coverage.intervals,
			members,
			wakes,
			topN: captureChanged ? 0 : undefined,
		});
	const driveRow = (d: Drive) => compare({ kind: 'drive', pool: d.pool, disk_id: d.diskId, name: d.name }, alone(d));

	const subjects: ComparisonSubject[] = [];
	for (const [pool, inPool] of pools) {
		const members = inPool.map(d => ({
			diskId: d.diskId,
			states: states.get(d.diskId)!,
			member: membership(db, pool, d.diskId),
		}));
		subjects.push(compare({ kind: 'pool', pool, disk_id: null, name: pool }, members));
		for (const d of focus.filter(f => f.pool === pool)) subjects.push(driveRow(d));
	}
	for (const d of focus.filter(f => f.pool === null || !pools.has(f.pool))) subjects.push(driveRow(d));
	return { ...base, coverage: coverage.source, subjects, ...(captureChanged ? { capture_changed: true } : {}) };
}
