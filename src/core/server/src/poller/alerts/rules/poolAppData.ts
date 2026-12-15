import { BUSY_WINDOW_SECONDS, busyIdentities, type BusyIdentity } from '../../../db/queries/activitySeconds';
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

export { busyIdentities, type BusyIdentity };

// Activity is measured per displayed workload. Frequent logical calls alone do
// not establish whether a drive stayed awake. Placement facts add context or
// stand alone as configuration advisories when a pool has no busy workload.
// Both checks stand aside on stale probe contact and system dataset pools (#225).
export const WINDOW_SECONDS = BUSY_WINDOW_SECONDS;
// UNVALIDATED(#649): the bar for eBPF logical active seconds, set to keep the file-event release's verdicts on
// the controlled continuous and intermittent writers. A writer active every few seconds keeps a pool awake below it.
export const MIN_ACTIVITY_SHARE = 0.8;

export type BusyObservation = BusyIdentity & {
	share: number;
	standsAside: boolean;
	raises: boolean;
};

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
			return {
				...b,
				share,
				standsAside,
				raises: recording && !standsAside && share >= MIN_ACTIVITY_SHARE,
			};
		})
		.sort((a, b) => b.share - a.share);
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

		const raised = new Set<string>();
		for (const b of identities) {
			if (!b.raises || raised.has(`${b.pool}:${b.identity}`)) continue;
			raised.add(`${b.pool}:${b.identity}`);
			const percent = b.lowerBound ? `at least ${Math.floor(b.share * 100)}` : `~${Math.round(b.share * 100)}`;
			observedPools.add(b.pool);
			const hours = Math.round(WINDOW_SECONDS / 3600);
			const poolFacts = factsByPool.get(b.pool) ?? [];
			// Cause, when known, displaces the generic remedy: naming the dataset
			// to move beats telling the user to move "this workload" somewhere.
			const cause = poolFacts.length > 0 ? poolFacts.map(describePlacement).join(' ') : '';
			const remedy =
				poolFacts.length > 0
					? `Consider ${joinRemedies(poolFacts.map(f => placementCopy(f.kind).remedy))}.`
					: 'Consider moving it to an SSD pool.';
			drafts.push({
				key: `${b.pool}:${b.identity}`,
				severity: 'warn',
				title: `${b.identity} has frequent file activity on ${b.pool}`,
				detail: `${b.identity}${b.isContainer ? ' (container)' : ''} had observed logical file activity in ${percent}% of the last ${hours}h on ${b.pool}. ${cause ? `${cause} ` : ''}${remedy}`,
				pool: b.pool,
				context: {
					pool: b.pool,
					identity: b.identity,
					busy_share: b.share,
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
					detail: `${describeDataset(f)} is on ${pool} and ${copy.keeps}. Consider ${copy.remedy}.`,
					pool,
					context: { pool, kind: f.kind, dataset: f.dataset, path: f.path },
				});
			}
		}

		return drafts;
	},
};
