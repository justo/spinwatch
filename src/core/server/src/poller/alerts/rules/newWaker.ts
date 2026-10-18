import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { probeIsRecording } from './probeUnreachable';

// Change detection over attribution history (#128): the dashboard shows *that*
// wakes rose; this rule says *who's new*. An identity (container, else
// process) that has no primary-attribution history against a pool over the
// trailing baseline and suddenly wakes it repeatedly is exactly the thing a
// user can't spot from charts — a new app, a re-enabled indexer, a changed
// mount.
//
// A pool only qualifies once its wake history reaches back a full baseline
// window — on a fresh install everything would otherwise be "new". Clears
// itself as the window slides: after 24h the waker has history and stops being
// new. Suppressed on stale probe contact.
const CANDIDATE_WINDOW_SECONDS = 86_400;
const BASELINE_WINDOW_SECONDS = 13 * 86_400;
// A pool qualifies once its wake history reaches back at least this far —
// enough baseline to call something "new" without demanding the full window.
const MIN_POOL_HISTORY_SECONDS = 7 * 86_400;
const MIN_WAKES = 3;

export const newWakerRule: AlertRule = {
	id: 'new_waker',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeIsRecording(ctx)) return [];

		const candidateFrom = ctx.now - CANDIDATE_WINDOW_SECONDS;
		const baselineFrom = candidateFrom - BASELINE_WINDOW_SECONDS;

		// Identity: container name when the waker ran in one, else process name.
		// NULLIF folds '' and NULL container names together.
		const rows = ctx.db
			.prepare(`
        WITH attrs AS (
          SELECT we.pool AS pool,
                 COALESCE(NULLIF(wa.container_name, ''), wa.process_name) AS identity,
                 wa.container_name AS container_name,
                 we.woken_at AS woken_at
          FROM wake_attributions wa
          JOIN wake_events we ON we.id = wa.wake_event_id
          WHERE wa.is_primary = 1 AND we.pool != ''
        )
        SELECT c.pool, c.identity, MAX(c.container_name) AS container_name, COUNT(*) AS wakes
        FROM attrs c
        WHERE c.woken_at >= ?
          AND NOT EXISTS (
            SELECT 1 FROM attrs b
            WHERE b.pool = c.pool AND b.identity = c.identity
              AND b.woken_at >= ? AND b.woken_at < ?
          )
          AND EXISTS (
            SELECT 1 FROM wake_events old WHERE old.pool = c.pool AND old.woken_at < ?
          )
        GROUP BY c.pool, c.identity
        HAVING wakes >= ?
      `)
			.all(candidateFrom, baselineFrom, candidateFrom, ctx.now - MIN_POOL_HISTORY_SECONDS, MIN_WAKES) as {
			pool: string;
			identity: string;
			container_name: string | null;
			wakes: number;
		}[];

		const monitored = monitoredPools(ctx.db);
		return rows
			.filter(r => monitored.has(r.pool))
			.map(r => ({
				key: `${r.pool}:${r.identity}`,
				severity: 'warn' as const,
				title: `New waker on ${r.pool}: ${r.identity}`,
				detail: `${r.identity}${r.container_name ? ' (container)' : ''} woke ${r.pool} ${r.wakes} times in the last 24h with no prior history over the previous two weeks. If this is expected, acknowledge; otherwise check what changed.`,
				pool: r.pool || null,
				context: { pool: r.pool, identity: r.identity, wakes: r.wakes },
			}));
	},
};
