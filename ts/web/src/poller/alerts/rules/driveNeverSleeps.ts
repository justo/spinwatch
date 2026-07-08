import type { Database } from 'bun:sqlite';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { coveredSeconds } from './poolStoppedSleeping';
import { probeContactIsFresh } from './probeUnreachable';

// The observational half of #75, shipped as an advisory rule (#127): a drive
// that never parks gets no wake events to explain, so without this the user
// just sees a perpetually-spinning disk and no answer. Two conditions, most
// specific first, one draft per disk:
//
//   1. "stopped sleeping after restart" — the drive slept repeatedly in the two
//      weeks before the current daemon session began, and not once since. This
//      targets the classic TrueNAS gotcha: HDD standby is applied via
//      `hdparm -S`, which does not persist across reboots.
//   2. "has not slept in N days" — no sleep at all in the trailing window (and
//      not currently asleep), whatever the cause: no standby timer, APM
//      128–254, or constant IO.
//
// Advisory tone: warn, never critical. #75's probe-side config reads will
// later upgrade the detail from outcome ("won't sleep") to cause ("APM 254").
// Skipped without ≥50% observation coverage; suppressed on stale probe contact.
const NEVER_WINDOW_SECONDS = 3 * 86_400;
const LOOKBACK_BEFORE_BOOT_SECONDS = 14 * 86_400;
const MIN_SLEEPS_BEFORE_BOOT = 3;
const MIN_SESSION_AGE_SECONDS = 86_400;
const MIN_COVERAGE_SHARE = 0.5;

export const driveNeverSleepsRule: AlertRule = {
	id: 'drive_never_sleeps',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeContactIsFresh(ctx)) return [];

		const windowFrom = ctx.now - NEVER_WINDOW_SECONDS;
		if (coveredSeconds(ctx.db, windowFrom, ctx.now) < MIN_COVERAGE_SHARE * NEVER_WINDOW_SECONDS) return [];

		const session = ctx.db.prepare('SELECT started_at FROM daemon_sessions ORDER BY started_at DESC LIMIT 1').get() as {
			started_at: number;
		} | null;

		const disks = ctx.db
			.prepare(`
        SELECT d.id AS disk_id, COALESCE(d.label, pm.device, 'disk ' || d.id) AS name
        FROM disks d
        JOIN pool_memberships pm ON pm.disk_id = d.id AND pm.left_at IS NULL
      `)
			.all() as { disk_id: number; name: string }[];

		const drafts: RuleDraft[] = [];
		for (const d of disks) {
			// Currently asleep, or asleep with no recent transitions → not a case.
			const latest = ctx.db
				.prepare('SELECT tier FROM disk_states WHERE disk_id = ? ORDER BY recorded_at DESC LIMIT 1')
				.get(d.disk_id) as { tier: string } | null;
			if (!latest || latest.tier === 'sleep') continue;

			// Condition 2 needs a mature session and zero sleeps since it began.
			if (
				session &&
				ctx.now - session.started_at >= MIN_SESSION_AGE_SECONDS &&
				sleepCount(ctx.db, d.disk_id, session.started_at, ctx.now) === 0 &&
				sleepCount(ctx.db, d.disk_id, session.started_at - LOOKBACK_BEFORE_BOOT_SECONDS, session.started_at) >=
					MIN_SLEEPS_BEFORE_BOOT
			) {
				drafts.push({
					key: String(d.disk_id),
					severity: 'warn',
					title: `${d.name} stopped sleeping after restart`,
					detail: `${d.name} slept regularly before the last SpinWatch restart and has not slept since. On TrueNAS, HDD standby (hdparm -S) does not persist across reboots — re-check the HDD Standby setting.`,
					context: { disk_id: d.disk_id, session_started_at: session.started_at },
				});
				continue;
			}

			// Condition 1: enough history, and no sleep at all in the window.
			const earliest = ctx.db
				.prepare('SELECT MIN(recorded_at) AS t FROM disk_states WHERE disk_id = ?')
				.get(d.disk_id) as { t: number | null };
			if (earliest.t === null || earliest.t > windowFrom) continue;
			if (sleepCount(ctx.db, d.disk_id, windowFrom, ctx.now) > 0) continue;

			const days = Math.round(NEVER_WINDOW_SECONDS / 86_400);
			drafts.push({
				key: String(d.disk_id),
				severity: 'warn',
				title: `${d.name} has not slept in ${days} days`,
				detail: `No sleep transitions observed on ${d.name} for ${days}+ days. Check its standby/APM configuration, or use continuous IO attribution to see what keeps it busy.`,
				context: { disk_id: d.disk_id, window_seconds: NEVER_WINDOW_SECONDS },
			});
		}
		return drafts;
	},
};

// sleepCount counts transitions *into* the sleep tier in [from, to).
function sleepCount(db: Database, diskId: number, from: number, to: number): number {
	const row = db
		.prepare(
			"SELECT COUNT(*) AS n FROM disk_states WHERE disk_id = ? AND tier = 'sleep' AND recorded_at >= ? AND recorded_at < ?",
		)
		.get(diskId, from, to) as { n: number };
	return row.n;
}
