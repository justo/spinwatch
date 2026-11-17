import type { Database } from 'bun:sqlite';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { unsupportedDiskIds } from '../unsupported';
import { probeIsRecording } from './probeUnreachable';

// The outcome-based replacement for the retired wake-count rule (#131): alert
// when a pool that used to sleep has stopped, measured against its own trailing
// baseline instead of a magic threshold.
//
// Windows: current = last 24h, baseline = the 6 days before that. A pool raises
// when its baseline sleep share was ≥ MIN_BASELINE_SHARE and its current share
// collapsed to ≤ MAX_CURRENT_SHARE. Pools that never slept well stay silent:
// this rule is about *change*.
//
// A ZFS pool sleeps only while every member drive does, so the pool's sleep
// share is approximated as the minimum member share — an upper bound on true
// all-asleep time, computed without interval intersection across drives. Good
// enough for "41% → 0%" detection, and it errs toward staying quiet.
//
// Observed time comes from daemon_sessions coverage; windows with < 50%
// coverage are skipped rather than guessed at (unobserved time is not awake
// time). Suppressed while probe contact is stale.
export const CURRENT_WINDOW_SECONDS = 86_400;
export const BASELINE_WINDOW_SECONDS = 6 * 86_400;
export const MIN_BASELINE_SHARE = 0.15;
export const MAX_CURRENT_SHARE = 0.02;
export const MIN_COVERAGE_SHARE = 0.5;

export type PoolSleepObservation = {
	pool: string;
	current: number | null; // pool share, the minimum over members; null = a member lacks history
	baseline: number | null;
	unsupported: number; // members whose power state is never read (#356); any voids both shares
	raises: boolean;
};

export type PoolSleepObservations = {
	recording: boolean;
	currentCovered: number;
	baselineCovered: number;
	covered: boolean; // both windows met MIN_COVERAGE_SHARE
	pools: PoolSleepObservation[];
};

// What the rule sees for every monitored pool, gates included; evaluate raises from it.
// Pools are skipped when a gate fails unless `all` is set, so a paused tick stays cheap.
export function observePoolSleep(ctx: AlertContext, all = false): PoolSleepObservations {
	const recording = probeIsRecording(ctx);
	const currentFrom = ctx.now - CURRENT_WINDOW_SECONDS;
	const baselineFrom = currentFrom - BASELINE_WINDOW_SECONDS;
	const currentCovered = coveredSeconds(ctx.db, currentFrom, ctx.now);
	const baselineCovered = coveredSeconds(ctx.db, baselineFrom, currentFrom);
	const covered =
		currentCovered >= MIN_COVERAGE_SHARE * CURRENT_WINDOW_SECONDS &&
		baselineCovered >= MIN_COVERAGE_SHARE * BASELINE_WINDOW_SECONDS;

	if (!all && !(recording && covered)) return { recording, currentCovered, baselineCovered, covered, pools: [] };

	const monitored = monitoredPools(ctx.db);
	const rows = ctx.db
		.prepare(
			"SELECT pool, GROUP_CONCAT(disk_id) AS disk_ids FROM pool_memberships WHERE left_at IS NULL AND pool != '' GROUP BY pool",
		)
		.all() as { pool: string; disk_ids: string }[];

	const unsupportedIds = unsupportedDiskIds(ctx.db);
	const pools: PoolSleepObservation[] = [];
	for (const p of rows) {
		if (!monitored.has(p.pool)) continue;
		const diskIds = p.disk_ids.split(',').map(Number);
		// The pool sleeps only while every member does, so a member never read leaves
		// that unknowable; the ATA members alone would report a pool asleep that is not.
		const unsupported = diskIds.filter(id => unsupportedIds.has(id)).length;
		// A member predating observation would skew the min, so one null voids the pool.
		const current = unsupported > 0 ? null : minShare(ctx, diskIds, currentFrom, ctx.now, currentCovered);
		const baseline = unsupported > 0 ? null : minShare(ctx, diskIds, baselineFrom, currentFrom, baselineCovered);
		const raises =
			recording &&
			covered &&
			current !== null &&
			baseline !== null &&
			baseline >= MIN_BASELINE_SHARE &&
			current <= MAX_CURRENT_SHARE;
		pools.push({ pool: p.pool, current, baseline, unsupported, raises });
	}
	return { recording, currentCovered, baselineCovered, covered, pools };
}

function minShare(ctx: AlertContext, diskIds: number[], from: number, to: number, covered: number): number | null {
	let min = Number.POSITIVE_INFINITY;
	for (const id of diskIds) {
		const share = sleepShare(ctx.db, id, from, to, covered);
		if (share === null) return null;
		min = Math.min(min, share);
	}
	return diskIds.length > 0 ? min : null;
}

export const poolStoppedSleepingRule: AlertRule = {
	id: 'pool_stopped_sleeping',
	evaluate(ctx: AlertContext): RuleDraft[] {
		return observePoolSleep(ctx)
			.pools.filter(p => p.raises)
			.map(p => ({
				key: p.pool,
				severity: 'warn' as const,
				title: `${p.pool} has stopped sleeping`,
				detail: `${p.pool} slept ~${Math.round(p.baseline! * 100)}% of observed time over the prior six days, ~${Math.round(
					p.current! * 100,
				)}% in the last 24h. Something new is keeping it awake — check recent wake causes and continuous IO.`,
				pool: p.pool,
				context: { pool: p.pool, baseline_share: p.baseline, current_share: p.current },
			}));
	},
};

// sleepShare returns the fraction of `covered` seconds the disk spent in the
// sleep tier over [from, to), reconstructed from the state-transition log with
// carry-in from the last state before the window. Returns null when the disk
// has no observation at or before `from` (not enough history to judge).
export function sleepShare(db: Database, diskId: number, from: number, to: number, covered: number): number | null {
	const carry = db
		.prepare('SELECT tier FROM disk_states WHERE disk_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1')
		.get(diskId, from) as { tier: string } | null;
	if (!carry) return null;

	const rows = db
		.prepare(
			'SELECT tier, recorded_at FROM disk_states WHERE disk_id = ? AND recorded_at > ? AND recorded_at <= ? ORDER BY recorded_at',
		)
		.all(diskId, from, to) as { tier: string; recorded_at: number }[];

	let sleep = 0;
	let cursor = from;
	let tier = carry.tier;
	for (const r of rows) {
		if (tier === 'sleep') sleep += r.recorded_at - cursor;
		cursor = r.recorded_at;
		tier = r.tier;
	}
	if (tier === 'sleep') sleep += to - cursor;
	return covered > 0 ? Math.min(1, sleep / covered) : null;
}

// coveredSeconds sums daemon_sessions overlap with [from, to) — the time
// SpinWatch was actually observing. effective session end = ended_at (graceful
// stop) or last_seen_at (hard kill).
export function coveredSeconds(db: Database, from: number, to: number): number {
	return daemonSessionIntervals(db, from, to).reduce((sum, s) => sum + (s.to - s.from), 0);
}

// The daemon_sessions behind coveredSeconds, clipped to [from, to), in start order.
export function daemonSessionIntervals(db: Database, from: number, to: number): { from: number; to: number }[] {
	const rows = db
		.prepare(
			'SELECT started_at, COALESCE(ended_at, last_seen_at) AS eff_end FROM daemon_sessions WHERE COALESCE(ended_at, last_seen_at) > ? AND started_at < ? ORDER BY started_at',
		)
		.all(from, to) as { started_at: number; eff_end: number }[];
	return rows
		.map(r => ({ from: Math.max(r.started_at, from), to: Math.min(r.eff_end, to) }))
		.filter(s => s.to > s.from);
}
