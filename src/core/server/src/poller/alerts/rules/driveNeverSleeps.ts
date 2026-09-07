import type { Database } from 'bun:sqlite';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { coveredSeconds } from './poolStoppedSleeping';
import { systemDatasetPools } from './poolSystemDataset';
import { probeIsRecording } from './probeUnreachable';

// The observational half of #75, shipped as an advisory rule (#127): a drive
// that never parks gets no wake events to explain, so without this the user
// just sees a perpetually-spinning disk and no answer. Two per-disk verdicts,
// most specific first:
//
//   restart — the drive slept repeatedly in the two weeks before the current
//     daemon session began, and not once since. Targets the TrueNAS gotcha:
//     HDD standby is applied via `hdparm -S`, which does not persist across
//     reboots.
//   never   — no sleep at all in the trailing window (and not currently
//     asleep), whatever the cause: no standby timer, APM 128–254, constant IO.
//
// Reporting granularity: a ZFS pool only spins down when *every* member does,
// so when all of a pool's active members share a verdict the alert is raised
// once for the pool ("pool2 has not slept in 3 days") instead of once per
// disk. A partial subset falls back to per-disk drafts; pool-less allowlist
// devices are always per-disk.
//
// Advisory tone: warn, never critical. Reporting the outcome ("won't sleep") is
// as far as this rule goes; naming the cause ("APM 254") needs the power-config
// reads in #17, surfaced by #220. Scoped to monitored (rotational) pools;
// skipped without ≥50% observation coverage; suppressed on stale probe contact.
//
// The one cause this rule does know is the system dataset (#225), and there the
// `never` verdict is a restatement of it: the pool draft drops to info and
// points at pool_system_dataset rather than telling the user to go check a
// standby setting that cannot help. `restart` is left alone — HDD standby not
// surviving a reboot is a separate fault that stays worth acting on.
const NEVER_WINDOW_SECONDS = 3 * 86_400;
const LOOKBACK_BEFORE_BOOT_SECONDS = 14 * 86_400;
const MIN_SLEEPS_BEFORE_BOOT = 3;
const MIN_SESSION_AGE_SECONDS = 86_400;
const MIN_COVERAGE_SHARE = 0.5;

type Verdict = 'none' | 'restart' | 'never';
type Member = { diskId: number; name: string; pool: string; verdict: Verdict };

export const driveNeverSleepsRule: AlertRule = {
	id: 'drive_never_sleeps',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeIsRecording(ctx)) return [];

		const windowFrom = ctx.now - NEVER_WINDOW_SECONDS;
		if (coveredSeconds(ctx.db, windowFrom, ctx.now) < MIN_COVERAGE_SHARE * NEVER_WINDOW_SECONDS) return [];

		const session = ctx.db.prepare('SELECT started_at FROM daemon_sessions ORDER BY started_at DESC LIMIT 1').get() as {
			started_at: number;
		} | null;

		const monitored = monitoredPools(ctx.db);
		const systemDataset = systemDatasetPools(ctx);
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
			const verdict = diskVerdict(ctx.db, d.disk_id, ctx.now, windowFrom, session);
			const list = byPool.get(d.pool);
			const m: Member = { diskId: d.disk_id, name: d.name, pool: d.pool, verdict };
			if (list) list.push(m);
			else byPool.set(d.pool, [m]);
		}

		const drafts: RuleDraft[] = [];
		for (const [pool, members] of byPool) {
			const affected = members.filter(m => m.verdict !== 'none');
			if (affected.length === 0) continue;

			// Whole monitored pool affected → one pool-level draft.
			if (pool !== '' && affected.length === members.length) {
				const allRestart = affected.every(m => m.verdict === 'restart');
				drafts.push(poolDraft(pool, allRestart ? 'restart' : 'never', systemDataset.has(pool)));
				continue;
			}

			// Partial subset, or pool-less devices → per-disk drafts.
			for (const m of affected) drafts.push(diskDraft(m));
		}
		return drafts;
	},
};

function poolDraft(pool: string, verdict: 'restart' | 'never', hostsSystemDataset: boolean): RuleDraft {
	if (verdict === 'restart') {
		return {
			key: `pool:${pool}`,
			severity: 'warn',
			title: `${pool} stopped sleeping after restart`,
			detail: `Every drive in ${pool} slept regularly before the last SpinWatch restart and none has slept since. On TrueNAS, HDD standby (hdparm -S) does not persist across reboots — re-check the HDD Standby setting.`,
			context: { pool, scope: 'pool', verdict },
		};
	}
	const days = Math.round(NEVER_WINDOW_SECONDS / 86_400);
	if (hostsSystemDataset) {
		return {
			key: `pool:${pool}`,
			severity: 'info',
			title: `${pool} has not slept in ${days} days`,
			detail: `No drive in ${pool} has recorded a sleep transition for ${days}+ days, which is expected while ${pool} hosts the TrueNAS system dataset — see that alert. Standby and APM settings cannot help until the dataset moves.`,
			context: { pool, scope: 'pool', verdict, cause: 'system_dataset' },
		};
	}
	return {
		key: `pool:${pool}`,
		severity: 'warn',
		title: `${pool} has not slept in ${days} days`,
		detail: `No drive in ${pool} has recorded a sleep transition for ${days}+ days. Check the pool's standby/APM configuration, or use continuous IO attribution to see what keeps it busy.`,
		context: { pool, scope: 'pool', verdict },
	};
}

function diskDraft(m: Member): RuleDraft {
	if (m.verdict === 'restart') {
		return {
			key: `disk:${m.diskId}`,
			severity: 'warn',
			title: `${m.name} stopped sleeping after restart`,
			detail: `${m.name} slept regularly before the last SpinWatch restart and has not slept since. On TrueNAS, HDD standby (hdparm -S) does not persist across reboots — re-check the HDD Standby setting.`,
			context: { disk_id: m.diskId, scope: 'disk', verdict: m.verdict },
		};
	}
	const days = Math.round(NEVER_WINDOW_SECONDS / 86_400);
	return {
		key: `disk:${m.diskId}`,
		severity: 'warn',
		title: `${m.name} has not slept in ${days} days`,
		detail: `No sleep transitions observed on ${m.name} for ${days}+ days. Check its standby/APM configuration, or use continuous IO attribution to see what keeps it busy.`,
		context: { disk_id: m.diskId, scope: 'disk', verdict: m.verdict },
	};
}

// diskVerdict classifies one disk. 'none' means not a case: currently asleep,
// no history, or it slept within the window.
function diskVerdict(
	db: Database,
	diskId: number,
	now: number,
	windowFrom: number,
	session: { started_at: number } | null,
): Verdict {
	const latest = db
		.prepare('SELECT tier FROM disk_states WHERE disk_id = ? ORDER BY recorded_at DESC LIMIT 1')
		.get(diskId) as { tier: string } | null;
	if (!latest || latest.tier === 'sleep') return 'none';

	if (
		session &&
		now - session.started_at >= MIN_SESSION_AGE_SECONDS &&
		sleepCount(db, diskId, session.started_at, now) === 0 &&
		sleepCount(db, diskId, session.started_at - LOOKBACK_BEFORE_BOOT_SECONDS, session.started_at) >=
			MIN_SLEEPS_BEFORE_BOOT
	) {
		return 'restart';
	}

	const earliest = db.prepare('SELECT MIN(recorded_at) AS t FROM disk_states WHERE disk_id = ?').get(diskId) as {
		t: number | null;
	};
	if (earliest.t === null || earliest.t > windowFrom) return 'none';
	if (sleepCount(db, diskId, windowFrom, now) > 0) return 'none';
	return 'never';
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
