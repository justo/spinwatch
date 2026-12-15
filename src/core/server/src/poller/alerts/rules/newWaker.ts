import { isActorSource, isTxgWriterSource } from '@spinwatch/shared';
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

type Candidate = {
	wake_id: number;
	pool: string;
	identity: string;
	container_name: string | null;
	source: string;
	woken_at: number;
};
type PoolHistory = { pool: string; hidden_all: number | null; hidden_writer: number | null; latest_old: number | null };

export const newWakerRule: AlertRule = {
	id: 'new_waker',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeIsRecording(ctx)) return [];

		const candidateFrom = ctx.now - CANDIDATE_WINDOW_SECONDS;
		const baselineFrom = candidateFrom - BASELINE_WINDOW_SECONDS;

		// Identity: container name when the waker ran in one, else process name.
		// NULLIF folds '' and NULL container names together.
		const attrs = `
          SELECT we.id AS wake_id, we.pool AS pool,
                 COALESCE(NULLIF(wa.container_name, ''), wa.process_name) AS identity,
                 wa.container_name AS container_name, wa.source AS source,
                 we.woken_at AS woken_at
          FROM wake_attributions wa
          JOIN wake_events we ON we.id = wa.wake_event_id
          WHERE wa.is_primary = 1 AND we.pool != '' AND wa.source != 'txg'`;
		const candidates = ctx.db
			.prepare(`
        WITH attrs AS (${attrs})
        SELECT c.* FROM attrs c
        WHERE c.woken_at >= ?
          AND NOT EXISTS (
            SELECT 1 FROM attrs b
            WHERE b.pool = c.pool AND b.identity = c.identity
              AND b.woken_at >= ? AND b.woken_at < ?
          )
      `)
			.all(candidateFrom, baselineFrom, candidateFrom) as Candidate[];

		// A baseline only speaks for an actor from the last wake that could have hidden it.
		const history = new Map(
			(
				ctx.db
					.prepare(`
        SELECT we.pool,
               MAX(CASE WHEN we.attribution_status = 'unavailable' THEN we.woken_at END) AS hidden_all,
               MAX(CASE WHEN we.attribution_status = 'unavailable' OR pa.source = 'txg' THEN we.woken_at END) AS hidden_writer,
               MAX(CASE WHEN we.woken_at < ?2 THEN we.woken_at END) AS latest_old
        FROM wake_events we
        LEFT JOIN wake_attributions pa ON pa.wake_event_id = we.id AND pa.is_primary = 1
        WHERE we.pool != '' AND we.woken_at < ?1
        GROUP BY we.pool
      `)
					.all(candidateFrom, ctx.now - MIN_POOL_HISTORY_SECONDS) as PoolHistory[]
			).map(h => [h.pool, h]),
		);
		const baselineStart = (c: Candidate): number | null => {
			const h = history.get(c.pool);
			if (!h || h.latest_old === null) return null;
			// ZFS and journal causes come from their own sensors, which capture coverage cannot hide.
			if (!isActorSource(c.source)) return baselineFrom;
			const hidden = isTxgWriterSource(c.source) ? h.hidden_writer : h.hidden_all;
			if (hidden != null && h.latest_old <= hidden) return null;
			return Math.max(baselineFrom, hidden == null ? 0 : hidden + 1);
		};

		const found = new Map<
			string,
			{ pool: string; identity: string; container: boolean; events: Map<number, string>; from: number }
		>();
		for (const c of candidates) {
			const from = baselineStart(c);
			if (from === null) continue;
			const key = `${c.pool}:${c.identity}`;
			const f = found.get(key) ?? {
				pool: c.pool,
				identity: c.identity,
				container: false,
				events: new Map<number, string>(),
				from,
			};
			f.events.set(c.wake_id, c.source);
			f.container ||= Boolean(c.container_name);
			f.from = Math.max(f.from, from);
			found.set(key, f);
		}

		const monitored = monitoredPools(ctx.db);
		return [...found.entries()]
			.filter(([, f]) => f.events.size >= MIN_WAKES && monitored.has(f.pool))
			.map(([key, f]) => {
				const sources = [...f.events.values()];
				const reads = sources.filter(s => s === 'disk_read').length;
				const likely = sources.filter(s => s === 'txg_candidate').length;
				const verified = sources.filter(s => s === 'txg_writer').length;
				const evidence = [
					reads && `${reads} read miss${reads === 1 ? '' : 'es'}`,
					likely && `${likely} likely writer match${likely === 1 ? '' : 'es'}`,
					verified && `${verified} verified TXG contribution${verified === 1 ? '' : 's'}`,
				]
					.filter(Boolean)
					.join(', ');
				const days = Math.floor((candidateFrom - f.from) / 86_400);
				let label = 'New waker';
				if (likely === sources.length) label = 'New likely writer';
				else if (verified === sources.length) label = 'New verified TXG contributor';
				else if (likely || verified) label = 'New wake activity';
				return {
					key,
					severity: 'warn' as const,
					title: `${label} on ${f.pool}: ${f.identity}`,
					detail: `${f.identity}${f.container ? ' (container)' : ''} was linked to ${sources.length} wakes on ${f.pool} in the last 24h${evidence ? ` (${evidence})` : ''}. No wakes were attributed to it in the preceding ${days} days.`,
					pool: f.pool,
					context: { pool: f.pool, identity: f.identity, wakes: sources.length, reads, likely, verified },
				};
			});
	},
};
