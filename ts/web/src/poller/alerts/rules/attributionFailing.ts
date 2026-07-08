import { readAttributionFailures, type AttributionQuerySource } from '../../attribution-health';
import type { AlertRule, RuleDraft } from '../types';
import { probeContactIsFresh } from './probeUnreachable';

// Consecutive failures of one attribution endpoint before it's alert-worthy.
// Attribution queries only run when a wake happens, so this is "the last N
// wakes couldn't be attributed via this source", not N ticks.
const FAILURE_THRESHOLD = 3;

const SOURCE_LABEL: Record<AttributionQuerySource, string> = {
	file: 'file events (fanotify)',
	zfs: 'ZFS activity',
	txg: 'ZFS txg',
	journal: 'journal',
};

// Raises per attribution source once its probe endpoint has failed several
// consecutive times. Wakes keep being recorded through these failures — they
// just come back unexplained, which the user has no other way to distinguish
// from a genuinely unattributable wake. The poll loop maintains the counters
// (see poller/attribution-health.ts); a successful query resets its source.
//
// Suppressed while probe contact is stale: during a full outage every endpoint
// fails, and probe_unreachable already says so once.
export const attributionFailingRule: AlertRule = {
	id: 'attribution_failing',
	evaluate(ctx): RuleDraft[] {
		if (!probeContactIsFresh(ctx)) return [];
		const counts = readAttributionFailures(ctx.config.attribution_failures);

		const drafts: RuleDraft[] = [];
		for (const source of Object.keys(SOURCE_LABEL) as AttributionQuerySource[]) {
			const n = counts[source];
			if (n < FAILURE_THRESHOLD) continue;
			drafts.push({
				key: source,
				severity: 'warn',
				title: `Wake attribution degraded: ${SOURCE_LABEL[source]}`,
				detail: `The last ${n} ${SOURCE_LABEL[source]} queries to the probe failed — recent wakes may show as unexplained.`,
				context: { source, consecutive_failures: n },
			});
		}
		return drafts;
	},
};
