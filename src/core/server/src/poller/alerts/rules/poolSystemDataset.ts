import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { describeDataset, isPlatformSourced, readPlacementFacts } from './placementFacts';
import { probeIsRecording } from './probeUnreachable';

// #225. The system dataset's children include netdata's metrics database and
// Samba's TDBs, and they are written continuously. A monitored pool hosting it
// therefore cannot ever be idle — not "is currently busy", cannot. Every other
// piece of sleep advice about that pool is downstream of this one fact, which
// is why this is its own rule at its own severity rather than a row in
// pool_appdata alongside the app-data findings.
//
// Severity tracks provenance (#225): `systemdataset.config` is TrueNAS stating
// where it put the dataset, and gets critical. A mount-table match is the same
// finding inferred, from a probe with no credential or one that could not reach
// middlewared, and stays at the warn it has always had.
//
// Suppressed on stale probe contact, like every other placement-derived rule.

// systemDatasetPools names the monitored pools in this state, for the rules
// whose advice it displaces. Exported rather than recomputed so "what counts as
// this state" is decided once.
export function systemDatasetPools(ctx: AlertContext): Set<string> {
	const monitored = monitoredPools(ctx.db);
	return new Set(
		readPlacementFacts(ctx.config.pool_placement)
			.filter(f => f.kind === 'system_dataset' && monitored.has(f.pool))
			.map(f => f.pool),
	);
}

export const poolSystemDatasetRule: AlertRule = {
	id: 'pool_system_dataset',
	evaluate(ctx: AlertContext): RuleDraft[] {
		if (!probeIsRecording(ctx)) return [];
		const monitored = monitoredPools(ctx.db);

		return readPlacementFacts(ctx.config.pool_placement)
			.filter(f => f.kind === 'system_dataset' && monitored.has(f.pool))
			.map(fact => {
				const confirmed = isPlatformSourced(fact);
				return {
					// Keyed on the pool: there is exactly one system dataset, and a
					// probe that gains a credential must update this alert rather
					// than raise a second one beside the inferred one.
					key: fact.pool,
					severity: confirmed ? ('critical' as const) : ('warn' as const),
					title: confirmed
						? `${fact.pool} cannot sleep because it hosts the TrueNAS system dataset`
						: `${fact.pool} may host the TrueNAS system dataset`,
					detail: [
						confirmed
							? `${describeDataset(fact)} is written to constantly.`
							: `SpinWatch inferred the placement of ${describeDataset(fact)} from the host mount table.`,
						confirmed
							? 'Move it to the boot pool or an SSD pool (System → Advanced → Storage).'
							: 'Check its location under System → Advanced → Storage.',
					].join(' '),
					pool: fact.pool,
					context: {
						pool: fact.pool,
						dataset: fact.dataset,
						path: fact.path,
						source: fact.source,
						pool_set: fact.pool_set,
						confirmed,
					},
				};
			});
	},
};
