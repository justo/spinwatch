import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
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
	const note = vdevNote(first.note);
	const parenthesised = note ? ` (${note})` : '';
	if (bad.length === 1) return `${first.device ?? 'A device'} is ${first.state}${parenthesised}.`;
	return `${bad.length} devices are not ONLINE, including ${first.device ?? 'one'} (${first.state}${note ? `, ${note}` : ''}).`;
}

// zpool parenthesises some of its own annotations ("(resilvering)"), and this
// prose adds a second pair — which rendered as "((resilvering))" (#288).
function vdevNote(note?: string): string {
	const text = (note ?? '').trim();
	return text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1).trim() : text;
}

// Per-state advice appended to the alert detail. Unknown states fall back to
// the generic line — zpool's vocabulary is stable but not worth failing over.
const STATE_ADVICE: Record<string, string> = {
	DEGRADED: 'One or more vdevs have failed but the pool is still serving data. Replace the failed device.',
	FAULTED: 'The pool cannot serve data. Check `zpool status` on the host immediately.',
	OFFLINE: 'The pool (or a top-level vdev) has been taken offline.',
	UNAVAIL: 'The pool cannot be opened: devices are missing or inaccessible.',
	REMOVED: 'A device was physically removed while the pool was running.',
};

// An open span means the operation is running right now — maintenance.ts closes
// a span at its last sighting, so a finished resilver has an `ended_at`.
// Sequential resilvers land under `rebuild`; both are a replacement in flight.
type OpenMaintenance = { kind: string; started_at: number };

function openReplacement(ctx: AlertContext, pool: string): OpenMaintenance | null {
	return ctx.db
		.prepare(
			`SELECT kind, started_at FROM maintenance_spans
       WHERE pool = ? AND ended_at IS NULL AND kind IN ('resilver', 'rebuild')
       ORDER BY started_at DESC LIMIT 1`,
		)
		.get(pool) as OpenMaintenance | null;
}

// Deliberately names the start rather than elapsed time: raiseAlert treats any
// change of detail as a re-raise and emits an SSE event, so a live duration
// would churn the alert every poll tick for the whole resilver.
function replacementAdvice(open: OpenMaintenance): string {
	const started = new Date(open.started_at * 1000).toISOString().replace('T', ' ').slice(0, 16);
	return (
		`A ${open.kind} has been running on this pool since ${started} UTC, so the replacement is already in progress. ` +
		'Follow it on the pool timeline; this alert clears on its own once the pool is ONLINE again.'
	);
}

// Raises critical for any pool the probe reports in a non-ONLINE state. The
// poll loop fetches GET /pools each tick and stamps the result into the
// `pool_health` config key as {"tank":"ONLINE",...}; ONLINE pools raise nothing.
// A pool the probe could not read this tick keeps its last stamped state
// (`poolSnapshot.ts`, #615), so a read failure never clears this alert.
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
			// A resilver in flight makes DEGRADED's "replace the failed device" the
			// one thing the operator is already doing (#289). Only DEGRADED: the
			// other states' advice is diagnosis, not a remedy to contradict.
			const replacement = state === 'DEGRADED' ? openReplacement(ctx, pool) : null;
			const advice = replacement
				? replacementAdvice(replacement)
				: (STATE_ADVICE[state] ?? `zpool reports the pool as ${state}. Check \`zpool status\` on the host.`);
			drafts.push({
				key: pool,
				severity: 'critical',
				title: `Pool ${pool} is ${state}`,
				detail: bad.length > 0 ? `${describeVdevs(bad)} ${advice}` : advice,
				// Projected, not passed through: the parsed vdevs still carry
				// read/write/cksum counters despite the narrower type, and raiseAlert
				// compares serialized context — so climbing error counts would re-raise
				// the alert and emit an SSE event every poll tick.
				pool,
				context: {
					pool,
					health: state,
					vdevs: bad.map(v => ({ device: v.device, state: v.state, note: vdevNote(v.note) || undefined })),
					...(replacement ? { resilver_started_at: replacement.started_at } : {}),
				},
			});
		}
		return drafts;
	},
};
