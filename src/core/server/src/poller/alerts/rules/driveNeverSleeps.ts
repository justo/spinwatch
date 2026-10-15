import type { Database } from 'bun:sqlite';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { coveredSeconds } from './poolStoppedSleeping';
import { probeIsRecording } from './probeUnreachable';

// A drive that slept regularly before the current daemon session and not once
// since: on TrueNAS, HDD standby (`hdparm -S`) does not persist across reboots.
// The id predates dropping the plain "has not slept in N days" verdict, which
// only restated what the dashboard already shows.
//
// A ZFS pool sleeps only when every member does, so a whole affected pool is
// one alert; a partial subset and pool-less devices are reported per disk.
const COVERAGE_WINDOW_SECONDS = 3 * 86_400;
const LOOKBACK_BEFORE_BOOT_SECONDS = 14 * 86_400;
const MIN_SLEEPS_BEFORE_BOOT = 3;
const MIN_SESSION_AGE_SECONDS = 86_400;
const MIN_COVERAGE_SHARE = 0.5;

type Member = { diskId: number; name: string; pool: string; lost: boolean };

export const driveNeverSleepsRule: AlertRule = {
	id: 'drive_never_sleeps',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeIsRecording(ctx)) return [];

		const windowFrom = ctx.now - COVERAGE_WINDOW_SECONDS;
		if (coveredSeconds(ctx.db, windowFrom, ctx.now) < MIN_COVERAGE_SHARE * COVERAGE_WINDOW_SECONDS) return [];

		const session = ctx.db.prepare('SELECT started_at FROM daemon_sessions ORDER BY started_at DESC LIMIT 1').get() as {
			started_at: number;
		} | null;
		if (!session || ctx.now - session.started_at < MIN_SESSION_AGE_SECONDS) return [];

		const monitored = monitoredPools(ctx.db);
		const disks = ctx.db
			.prepare(`
        SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, pm.pool AS pool
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
      `)
			.all() as { disk_id: number; name: string; pool: string }[];

		// Group members by pool ('' = pool-less allowlist devices, kept per-disk).
		const byPool = new Map<string, Member[]>();
		for (const d of disks) {
			if (d.pool !== '' && !monitored.has(d.pool)) continue;
			const m: Member = {
				diskId: d.disk_id,
				name: d.name,
				pool: d.pool,
				lost: standbyLost(ctx.db, d.disk_id, ctx.now, session.started_at),
			};
			const list = byPool.get(d.pool);
			if (list) list.push(m);
			else byPool.set(d.pool, [m]);
		}

		const drafts: RuleDraft[] = [];
		for (const [pool, members] of byPool) {
			const affected = members.filter(m => m.lost);
			if (affected.length === 0) continue;
			if (pool !== '' && affected.length === members.length) {
				drafts.push(poolDraft(pool));
				continue;
			}
			for (const m of affected) drafts.push(diskDraft(m));
		}
		return drafts;
	},
};

function poolDraft(pool: string): RuleDraft {
	return {
		key: `pool:${pool}`,
		severity: 'warn',
		title: `${pool} stopped sleeping after restart`,
		detail: `Every drive in ${pool} slept regularly before the last SpinWatch restart and none has slept since. On TrueNAS, HDD standby (hdparm -S) does not persist across reboots — re-check the HDD Standby setting.`,
		context: { pool, scope: 'pool', verdict: 'restart' },
	};
}

function diskDraft(m: Member): RuleDraft {
	return {
		key: `disk:${m.diskId}`,
		severity: 'warn',
		title: `${m.name} stopped sleeping after restart`,
		detail: `${m.name} slept regularly before the last SpinWatch restart and has not slept since. On TrueNAS, HDD standby (hdparm -S) does not persist across reboots — re-check the HDD Standby setting.`,
		context: { disk_id: m.diskId, scope: 'disk', verdict: 'restart' },
	};
}

function standbyLost(db: Database, diskId: number, now: number, sessionStart: number): boolean {
	const latest = db
		.prepare('SELECT tier FROM disk_states WHERE disk_id = ? ORDER BY recorded_at DESC LIMIT 1')
		.get(diskId) as { tier: string } | null;
	if (!latest || latest.tier === 'sleep') return false;
	return (
		sleepCount(db, diskId, sessionStart, now) === 0 &&
		sleepCount(db, diskId, sessionStart - LOOKBACK_BEFORE_BOOT_SECONDS, sessionStart) >= MIN_SLEEPS_BEFORE_BOOT
	);
}

// sleepCount counts transitions *into* the sleep tier in [from, to).
function sleepCount(db: Database, diskId: number, from: number, to: number): number {
	const row = db
		.prepare(
			"SELECT COUNT(*) AS n FROM disk_states WHERE disk_id = ? AND tier = 'sleep' AND recorded_at >= ? AND recorded_at < ?",
		)
		.get(diskId, from, to) as { n: number };
	return row.n;
}
