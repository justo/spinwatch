import { monitoredPools } from '../monitoredPools';
import type { AlertRule, RuleDraft } from '../types';
import { probeIsRecording } from './probeUnreachable';

// The vdev shape as the poll loop stamps it into `pool_status`. Structurally
// typed rather than imported from the probe client so a malformed or older
// payload degrades to "no detail" instead of throwing inside a rule pass.
type ProbeVdev = { device?: string; state?: string; note?: string };

// describeVdevs names the drives behind a pool's state. One drive reads as a
// sentence; several collapse to a count, because an alert detail that lists six
// device paths is one nobody finishes reading.
function describeVdevs(bad: ProbeVdev[]): string {
	const first = bad[0]!;
	const note = first.note ? ` (${first.note})` : '';
	if (bad.length === 1) return `${first.device ?? 'A device'} is ${first.state}${note}.`;
	return `${bad.length} devices are not ONLINE, including ${first.device ?? 'one'} (${first.state}${note ? `, ${first.note}` : ''}).`;
}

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
		if (!probeIsRecording(ctx)) return [];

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

		// Vdev detail, when the probe supplies it (#209). Without it the alert can
		// only say a pool is degraded; with it, it can say which drive to pull.
		// Read out of `pool_status` rather than parsed here in full: only the vdev
		// list matters to an alert, and a malformed or older payload degrades to
		// "no detail" instead of throwing inside a rule pass.
		let vdevs: Record<string, ProbeVdev[]> = {};
		try {
			const parsed = JSON.parse(ctx.config.pool_status ?? '{}') as unknown;
			if (parsed && typeof parsed === 'object') {
				for (const [pool, rec] of Object.entries(parsed as Record<string, unknown>)) {
					const list = (rec as { vdevs?: unknown } | null)?.vdevs;
					if (Array.isArray(list)) vdevs[pool] = list as ProbeVdev[];
				}
			}
		} catch {
			vdevs = {};
		}

		const drafts: RuleDraft[] = [];
		for (const [pool, state] of Object.entries(health)) {
			if (!monitored.has(pool)) continue;
			if (typeof state !== 'string' || state === '' || state === 'ONLINE') continue;
			const bad = (vdevs[pool] ?? []).filter(
				v => v && typeof v.state === 'string' && v.state.toUpperCase() !== 'ONLINE',
			);
			const advice = STATE_ADVICE[state] ?? `zpool reports the pool as ${state}. Check \`zpool status\` on the host.`;
			drafts.push({
				key: pool,
				severity: 'critical',
				title: `Pool ${pool} is ${state}`,
				detail: bad.length > 0 ? `${describeVdevs(bad)} ${advice}` : advice,
				// Projected, not passed through: the parsed vdevs still carry
				// read/write/cksum counters despite the narrower type, and raiseAlert
				// compares serialized context — so climbing error counts would re-raise
				// the alert and emit an SSE event every poll tick.
				context: {
					pool,
					health: state,
					vdevs: bad.map(v => ({ device: v.device, state: v.state, note: v.note })),
				},
			});
		}
		return drafts;
	},
};
