import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { probeContactIsFresh } from './probeUnreachable';

// The behavioural half of #130: a pool hosting active app data (Docker
// data-root, appdata, a chatty container) can never sleep, and the connection
// is invisible on the dashboard. Continuous IO attribution (#84) already
// records per-identity activity sessions; when one identity holds
// near-continuous IO against a pool across the window, name it and say the
// quiet part: this pool cannot sleep while it hosts that workload.
//
// Config detection (Docker data-root / system dataset placement, #77) will
// later upgrade the detail from "is being kept awake" to "because the Docker
// data-root lives here". Rule is naturally self-gating: with the sampler off
// there are no io_sessions rows, so it never fires. Suppressed on stale probe
// contact.
const WINDOW_SECONDS = 12 * 3600;
const MIN_BUSY_SHARE = 0.8;

export const poolAppDataRule: AlertRule = {
	id: 'pool_appdata',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeContactIsFresh(ctx)) return [];
		// io_sessions covers every pool the sampler watches, including SSD app
		// pools; scope to monitored (rotational) pools only.
		const monitored = monitoredPools(ctx.db);
		const from = ctx.now - WINDOW_SECONDS;

		const rows = ctx.db
			.prepare(`
        SELECT pool,
               COALESCE(NULLIF(container_name, ''), process_name) AS identity,
               MAX(container_name != '') AS is_container,
               started_at, ended_at
        FROM io_sessions
        WHERE ended_at > ? AND started_at < ? AND pool != ''
        GROUP BY pool, identity, started_at, ended_at
        ORDER BY pool, identity, started_at
      `)
			.all(from, ctx.now) as {
			pool: string;
			identity: string;
			is_container: number;
			started_at: number;
			ended_at: number;
		}[];

		// Union each identity's session intervals clipped to the window.
		const busy = new Map<
			string,
			{ pool: string; identity: string; isContainer: boolean; seconds: number; end: number }
		>();
		for (const r of rows) {
			const key = `${r.pool} ${r.identity}`;
			const lo = Math.max(r.started_at, from);
			const hi = Math.min(r.ended_at, ctx.now);
			if (hi <= lo) continue;
			const cur = busy.get(key);
			if (!cur) {
				busy.set(key, {
					pool: r.pool,
					identity: r.identity,
					isContainer: r.is_container === 1,
					seconds: hi - lo,
					end: hi,
				});
			} else {
				// Rows are start-ordered; only count the part past the union's end.
				const add = Math.max(0, hi - Math.max(lo, cur.end));
				cur.seconds += add;
				cur.end = Math.max(cur.end, hi);
			}
		}

		const drafts: RuleDraft[] = [];
		for (const b of busy.values()) {
			if (!monitored.has(b.pool)) continue;
			const share = b.seconds / WINDOW_SECONDS;
			if (share < MIN_BUSY_SHARE) continue;
			const hours = Math.round(WINDOW_SECONDS / 3600);
			drafts.push({
				key: `${b.pool}:${b.identity}`,
				severity: 'warn',
				title: `${b.identity} is keeping ${b.pool} awake`,
				detail: `${b.identity}${b.isContainer ? ' (container)' : ''} has had near-continuous IO on ${b.pool} for the last ${hours}h (~${Math.round(share * 100)}% of the time). ${b.pool} cannot sleep while it hosts active app data — consider moving this workload to an SSD pool.`,
				context: { pool: b.pool, identity: b.identity, busy_share: share },
			});
		}
		return drafts;
	},
};
