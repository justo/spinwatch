import type { Database } from 'bun:sqlite';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { coveredSeconds } from './poolStoppedSleeping';
import { probeIsRecording } from './probeUnreachable';

// A drive that slept regularly, then not once since a SpinWatch restart. A whole
// affected pool is one alert; a partial subset and pool-less devices are per disk.
const COVERAGE_WINDOW_SECONDS = 3 * 86_400;
const LOOKBACK_BEFORE_BOOT_SECONDS = 14 * 86_400;
export const MIN_SLEEPS_BEFORE_BOOT = 3;
const MIN_SESSION_AGE_SECONDS = 86_400;
const MIN_COVERAGE_SHARE = 0.5;

export type StandbyLossReason =
	| 'lost'
	| 'no_state'
	| 'asleep_now'
	| 'unreadable'
	| 'unsupported'
	| 'never_slept'
	| 'no_restart_since_sleep'
	| 'restart_too_recent'
	| 'few_sleeps_before_restart';

export type StandbyLossMember = { diskId: number; name: string; pool: string; reason: StandbyLossReason };

export type StandbyLossObservations = {
	recording: boolean;
	covered: boolean; // MIN_COVERAGE_SHARE of the last COVERAGE_WINDOW_SECONDS observed
	members: StandbyLossMember[];
};

// What the rule sees for every monitored member, gates included; evaluate raises from it.
// Members are skipped when a gate fails unless `all` is set, so a paused tick stays cheap.
export function observeStandbyLoss(ctx: AlertContext, all = false): StandbyLossObservations {
	const recording = probeIsRecording(ctx);
	const windowFrom = ctx.now - COVERAGE_WINDOW_SECONDS;
	const covered = coveredSeconds(ctx.db, windowFrom, ctx.now) >= MIN_COVERAGE_SHARE * COVERAGE_WINDOW_SECONDS;
	if (!all && !(recording && covered)) return { recording, covered, members: [] };
	const monitored = monitoredPools(ctx.db);
	const rows = ctx.db
		.prepare(`
      SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name, pm.pool AS pool
      FROM disks d
      JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
    `)
		.all() as { disk_id: number; name: string; pool: string }[];
	const members = rows
		.filter(d => d.pool === '' || monitored.has(d.pool))
		.map(d => ({
			diskId: d.disk_id,
			name: d.name,
			pool: d.pool,
			reason: standbyLossReason(ctx.db, d.disk_id, ctx.now),
		}));
	return { recording, covered, members };
}

export const driveNeverSleepsRule: AlertRule = {
	id: 'drive_never_sleeps',
	evaluate(ctx: AlertContext): RuleDraft[] {
		const obs = observeStandbyLoss(ctx);
		if (!obs.recording || !obs.covered) return [];

		// Group members by pool ('' = pool-less allowlist devices, kept per-disk).
		const byPool = new Map<string, StandbyLossMember[]>();
		for (const m of obs.members) {
			const list = byPool.get(m.pool);
			if (list) list.push(m);
			else byPool.set(m.pool, [m]);
		}

		const drafts: RuleDraft[] = [];
		for (const [pool, members] of byPool) {
			const affected = members.filter(m => m.reason === 'lost');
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
		detail: `Every drive in ${pool} slept regularly until a SpinWatch restart and none has slept since. A bus reset or hot-plug drops the standby timer, and TrueNAS reapplies it only at boot or when the HDD Standby value changes — change that value, or reboot, to restore it.`,
		pool,
		context: { pool, scope: 'pool', verdict: 'restart' },
	};
}

function diskDraft(m: StandbyLossMember): RuleDraft {
	return {
		key: `disk:${m.diskId}`,
		severity: 'warn',
		title: `${m.name} stopped sleeping after restart`,
		detail: `${m.name} slept regularly until a SpinWatch restart and has not slept since. A bus reset or hot-plug drops the standby timer, and TrueNAS reapplies it only at boot or when the HDD Standby value changes — change that value, or reboot, to restore it.`,
		diskId: m.diskId,
		pool: m.pool || null,
		context: { disk_id: m.diskId, scope: 'disk', verdict: 'restart' },
	};
}

// Measured from the first restart after the drive's last sleep, so a later
// restart neither clears the alert nor moves the evidence. Unreadable is unknown.
export function standbyLost(db: Database, diskId: number, now: number): boolean {
	return standbyLossReason(db, diskId, now) === 'lost';
}

export function standbyLossReason(db: Database, diskId: number, now: number): StandbyLossReason {
	const latest = db
		.prepare('SELECT tier FROM disk_states WHERE disk_id = ? ORDER BY recorded_at DESC LIMIT 1')
		.get(diskId) as { tier: string } | null;
	if (!latest) return 'no_state';
	if (latest.tier === 'sleep') return 'asleep_now';
	if (latest.tier === 'unreadable') return 'unreadable';
	if (latest.tier === 'unsupported') return 'unsupported';
	const lastSleep = db
		.prepare("SELECT MAX(recorded_at) AS t FROM disk_states WHERE disk_id = ? AND tier = 'sleep'")
		.get(diskId) as { t: number | null };
	if (lastSleep.t === null) return 'never_slept';
	const boundary = db
		.prepare('SELECT MIN(started_at) AS t FROM daemon_sessions WHERE started_at > ?')
		.get(lastSleep.t) as { t: number | null };
	if (boundary.t === null) return 'no_restart_since_sleep';
	if (now - boundary.t < MIN_SESSION_AGE_SECONDS) return 'restart_too_recent';
	return sleepCount(db, diskId, boundary.t - LOOKBACK_BEFORE_BOOT_SECONDS, boundary.t) >= MIN_SLEEPS_BEFORE_BOOT
		? 'lost'
		: 'few_sleeps_before_restart';
}

// Transitions into the sleep tier in [from, to); repeated sleep rows (a raw-state
// change while parked, a restart's first observation) are one nap.
export function sleepCount(db: Database, diskId: number, from: number, to: number): number {
	const row = db
		.prepare(
			`SELECT COUNT(*) AS n FROM (
         SELECT tier, recorded_at, LAG(tier) OVER (ORDER BY recorded_at) AS prev
           FROM disk_states WHERE disk_id = ?)
        WHERE tier = 'sleep' AND (prev IS NULL OR prev <> 'sleep') AND recorded_at >= ? AND recorded_at < ?`,
		)
		.get(diskId, from, to) as { n: number };
	return row.n;
}
