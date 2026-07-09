import { monitoredPools } from '../monitoredPools';
import type { AlertRule, RuleDraft } from '../types';
import { probeContactIsFresh } from './probeUnreachable';

// Per-state advice appended to the alert detail. Unknown states fall back to
// the generic line — zpool's vocabulary is stable but not worth failing over.
const STATE_ADVICE: Record<string, string> = {
	DEGRADED: 'One or more vdevs have failed but the pool is still serving data — replace the failed device.',
	FAULTED: 'The pool cannot serve data. Check `zpool status` on the host immediately.',
	OFFLINE: 'The pool (or a top-level vdev) has been taken offline.',
	UNAVAIL: 'The pool cannot be opened — devices are missing or inaccessible.',
	REMOVED: 'A device was physically removed while the pool was running.',
};

// Raises critical for any pool the probe reports in a non-ONLINE state. The
// poll loop fetches GET /pools each tick and stamps the result into the
// `pool_health` config key as {"tank":"ONLINE",...}; ONLINE pools (and pools
// the probe couldn't read, which it omits) raise nothing.
//
// Suppressed while probe contact is stale: a stale health snapshot says
// nothing trustworthy about the pool — probe_unreachable owns that condition.
export const poolHealthRule: AlertRule = {
	id: 'pool_health',
	evaluate(ctx): RuleDraft[] {
		const raw = ctx.config.pool_health;
		if (!raw) return [];
		if (!probeContactIsFresh(ctx)) return [];

		let health: Record<string, string>;
		try {
			health = JSON.parse(raw) as Record<string, string>;
		} catch {
			return [];
		}

		// The probe's /pools snapshot covers every pool on the host; only alert on
		// the ones SpinWatch monitors (rotational). An SSD pool going DEGRADED is
		// not our concern.
		const monitored = monitoredPools(ctx.db);

		const drafts: RuleDraft[] = [];
		for (const [pool, state] of Object.entries(health)) {
			if (!monitored.has(pool)) continue;
			if (typeof state !== 'string' || state === '' || state === 'ONLINE') continue;
			drafts.push({
				key: pool,
				severity: 'critical',
				title: `Pool ${pool} is ${state}`,
				detail: STATE_ADVICE[state] ?? `zpool reports the pool as ${state}. Check \`zpool status\` on the host.`,
				context: { pool, health: state },
			});
		}
		return drafts;
	},
};
