import type { Database } from 'bun:sqlite';
import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import {
	dedupePlacement,
	describeDataset,
	describePlacement,
	joinRemedies,
	placementCopy,
	readPlacementFacts,
} from './placementFacts';
import { systemDatasetPools } from './poolSystemDataset';
import { probeIsRecording } from './probeUnreachable';

// The behavioural half of #130: a pool hosting active app data (Docker
// data-root, appdata, a chatty container) can never sleep, and the connection
// is invisible on the dashboard. Continuous IO attribution (#84) already
// records per-identity activity sessions; when one identity holds
// near-continuous IO against a pool across the window, name it and say the
// quiet part: this pool cannot sleep while it hosts that workload.
//
// The configuration half arrives as placement facts on the probe's /info
// (#77's collectors, stamped into `pool_placement` by the poll loop). It plays
// two parts here. Where a pool is already observably busy, it upgrades the
// detail from "is being kept awake" to "because the Docker data-root lives
// here". Where it is not, it stands alone: an idle app pool is still a pool
// that will be woken the moment the app starts, and that is invisible to any
// amount of behavioural observation.
//
// The behavioural half is naturally self-gating: with the sampler off there are
// no io_sessions rows. The configuration half deliberately is not — it needs no
// sampler, so a default install gets the advisory. Both are suppressed on stale
// probe contact.
//
// A pool hosting the system dataset is out of scope for this rule entirely
// (#225): pool_system_dataset already says that pool cannot sleep, and naming a
// container that is also busy on it would read as a second, competing remedy
// for a pool where nothing else matters until the dataset moves.
export const WINDOW_SECONDS = 12 * 3600;
export const MIN_BUSY_SHARE = 0.8;

export type BusyObservation = BusyIdentity & { share: number; standsAside: boolean; raises: boolean };

export type BusyObservations = {
	recording: boolean;
	monitored: Set<string>;
	systemDataset: Set<string>;
	identities: BusyObservation[];
};

// Busy identities on monitored pools, with the rule's gates; evaluate raises from it.
// A pool hosting the system dataset stands aside (#225), as the header explains.
export function observeBusy(ctx: AlertContext, all = false): BusyObservations {
	const recording = probeIsRecording(ctx);
	// io_sessions covers every pool the sampler watches, including SSD app
	// pools; scope to monitored (rotational) pools only.
	const monitored = monitoredPools(ctx.db);
	const systemDataset = systemDatasetPools(ctx);
	if (!all && !recording) return { recording, monitored, systemDataset, identities: [] };
	const identities = busyIdentities(ctx.db, ctx.now - WINDOW_SECONDS, ctx.now)
		.filter(b => monitored.has(b.pool))
		.map(b => {
			const share = b.seconds / WINDOW_SECONDS;
			const standsAside = systemDataset.has(b.pool);
			return { ...b, share, standsAside, raises: recording && !standsAside && share >= MIN_BUSY_SHARE };
		});
	return { recording, monitored, systemDataset, identities };
}

export const poolAppDataRule: AlertRule = {
	id: 'pool_appdata',
	evaluate(ctx: AlertContext): RuleDraft[] {
		const { recording, monitored, systemDataset, identities } = observeBusy(ctx);
		if (!recording) return [];

		// Placement facts, scoped to monitored pools and collapsed so the Docker
		// data-root and the apps dataset it lives inside are one finding.
		const facts = dedupePlacement(readPlacementFacts(ctx.config.pool_placement)).filter(
			f => monitored.has(f.pool) && f.kind !== 'system_dataset' && !systemDataset.has(f.pool),
		);
		const factsByPool = new Map<string, typeof facts>();
		for (const f of facts) {
			const list = factsByPool.get(f.pool);
			if (list) list.push(f);
			else factsByPool.set(f.pool, [f]);
		}

		const drafts: RuleDraft[] = [];
		const observedPools = new Set<string>();

		for (const b of identities) {
			if (!b.raises) continue;
			const share = b.share;
			observedPools.add(b.pool);
			const hours = Math.round(WINDOW_SECONDS / 3600);
			const poolFacts = factsByPool.get(b.pool) ?? [];
			// Cause, when known, displaces the generic remedy: naming the dataset
			// to move beats telling the user to move "this workload" somewhere.
			const cause = poolFacts.length > 0 ? poolFacts.map(describePlacement).join(' ') : '';
			const remedy =
				poolFacts.length > 0
					? `Consider ${joinRemedies(poolFacts.map(f => placementCopy(f.kind).remedy))}.`
					: `${b.pool} cannot sleep while it hosts active app data — consider moving this workload to an SSD pool.`;
			drafts.push({
				key: `${b.pool}:${b.identity}`,
				severity: 'warn',
				title: `${b.identity} is keeping ${b.pool} awake`,
				detail: `${b.identity}${b.isContainer ? ' (container)' : ''} has had near-continuous IO on ${b.pool} for the last ${hours}h (~${Math.round(share * 100)}% of the time). ${cause ? `${cause} ` : ''}${remedy}`,
				pool: b.pool,
				context: {
					pool: b.pool,
					identity: b.identity,
					busy_share: share,
					...(poolFacts.length > 0 ? { placement: poolFacts } : {}),
				},
			});
		}

		// Standing advisories for pools with no observed culprit. A pool that
		// already has a behavioural alert is skipped rather than doubled: the
		// alert above now carries the same cause and names who is acting on it,
		// so a second one would be the same sentence without the culprit.
		for (const [pool, poolFacts] of factsByPool) {
			if (observedPools.has(pool)) continue;
			for (const f of poolFacts) {
				const copy = placementCopy(f.kind);
				drafts.push({
					// Keyed on the dataset, not the kind: a pool carrying both the
					// current and the pre-Docker apps dataset reports two app_data
					// facts, and they are two different things to move.
					key: `placement:${f.kind}:${f.dataset}`,
					severity: copy.severity,
					title: `${pool} hosts ${copy.noun}`,
					detail: `${describeDataset(f)} is on ${pool} — ${copy.keeps}, so ${pool} will not sleep for long while it is there. Consider ${copy.remedy}.`,
					pool,
					context: { pool, kind: f.kind, dataset: f.dataset, path: f.path },
				});
			}
		}

		return drafts;
	},
};

export type BusyIdentity = { pool: string; identity: string; isContainer: boolean; seconds: number; end: number };

// Each identity's io_sessions intervals, unioned and clipped to [from, to).
export function busyIdentities(db: Database, from: number, to: number): BusyIdentity[] {
	const rows = db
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
		.all(from, to) as {
		pool: string;
		identity: string;
		is_container: number;
		started_at: number;
		ended_at: number;
	}[];

	const busy = new Map<string, BusyIdentity>();
	for (const r of rows) {
		const key = `${r.pool} ${r.identity}`;
		const lo = Math.max(r.started_at, from);
		const hi = Math.min(r.ended_at, to);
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
			cur.seconds += Math.max(0, hi - Math.max(lo, cur.end));
			cur.end = Math.max(cur.end, hi);
		}
	}
	return [...busy.values()];
}
