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
// Severity tracks provenance (#175): `systemdataset.config` is TrueNAS stating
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
					title: `${fact.pool} cannot sleep — it hosts the TrueNAS system dataset`,
					detail: [
						`The TrueNAS system dataset is on ${fact.pool}: ${describeDataset(fact)}.`,
						"netdata's metrics database and Samba's databases are written there continuously, so",
						`${fact.pool} cannot sleep for long — no amount of fixing application behaviour will change that.`,
						placementNote(fact.source, fact.pool_set),
						'Move the system dataset to the boot pool or an SSD pool (System → Advanced → Storage).',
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

// Telling someone to undo a choice they made reads differently from telling
// them a default is costing them, so say which one this is. An inferred fact
// carries neither claim.
function placementNote(source: string | undefined, poolSet: boolean | undefined): string {
	if (source !== 'platform') return 'SpinWatch inferred this from the host mount table.';
	if (poolSet === false)
		return 'TrueNAS defaulted it here rather than being told to, so nothing depends on it staying.';
	return 'This pool was chosen for it, so check what else expects it here before moving it.';
}
