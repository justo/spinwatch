import { monitoredPools } from '../monitoredPools';
import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { probeIsRecording } from './probeUnreachable';

// The vdev shape as the poll loop stamps it into `pool_status`. Structurally
// typed rather than imported from the probe client so a malformed or older
// payload degrades to "no detail" instead of throwing inside a rule pass.
type ProbeVdev = { device?: string; state?: string; note?: string; class?: string };

// A failed SLOG or special vdev is a different repair from a failed platter, so
// the alert says which role the device plays. Data is the unmarked case.
function vdevName(v: ProbeVdev): string {
	const device = v.device ?? 'a device';
	return v.class && v.class !== 'data' ? `${v.class} device ${device}` : device;
}

const capitalise = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

// describeVdevs names the drives behind a pool's state. One drive reads as a
// sentence; several collapse to a count, because an alert detail that lists six
// device paths is one nobody finishes reading.
function describeVdevs(bad: ProbeVdev[]): string {
	const first = bad[0]!;
	const note = vdevNote(first.note);
	const parenthesised = note ? ` (${note})` : '';
	if (bad.length === 1) return `${capitalise(vdevName(first))} is ${first.state}${parenthesised}.`;
	return `${bad.length} devices are not ONLINE, including ${vdevName(first)} (${first.state}${note ? `, ${note}` : ''}).`;
}

// A spare row is AVAIL when idle and INUSE once it has taken over; neither is a
// fault in the spare itself, so spare rows never count as bad devices (#310).
const isSpare = (v: ProbeVdev): boolean => v.class === 'spare';
const spareInUse = (v: ProbeVdev): boolean => isSpare(v) && (v.state ?? '').toUpperCase() === 'INUSE';

function describeSpares(inUse: ProbeVdev[]): string {
	const devices = inUse.map(v => v.device ?? 'a spare').join(', ');
	return inUse.length === 1 ? `Hot spare ${devices} is in use.` : `Hot spares ${devices} are in use.`;
}

const SPARE_STILL_ATTACHED_ADVICE =
	'The pool is ONLINE but still running on its hot spare, so it has no spare for the next failure. ' +
	'Once the original member is healthy or replaced, `zpool detach` the spare to return it to standby.';

// zpool parenthesises some of its own annotations ("(resilvering)"), and this
// prose adds a second pair — which rendered as "((resilvering))" (#288).
function vdevNote(note?: string): string {
	const text = (note ?? '').trim();
	return text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1).trim() : text;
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
		`A ${open.kind} has been running on this pool since ${started} UTC — the replacement is already in progress. ` +
		'Follow it on the pool timeline; this alert clears on its own once the pool is ONLINE again.'
	);
}

// Raises critical for any pool the probe reports in a non-ONLINE state, and warn
// for an ONLINE pool still running on a hot spare. The poll loop fetches GET
// /pools each tick and stamps the result into the `pool_health` config key as
// {"tank":"ONLINE",...}; pools the probe couldn't read, which it omits, raise
// nothing.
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
			if (typeof state !== 'string' || state === '') continue;
			const leaves = (vdevs[pool] ?? []).filter(v => v && typeof v.state === 'string');
			const inUse = leaves.filter(spareInUse);
			// ZFS leaves a spare attached after the member it replaced comes back,
			// and the pool reads ONLINE: the one state where only the spare says
			// anything is wrong.
			if (state === 'ONLINE') {
				if (inUse.length > 0) {
					drafts.push({
						key: pool,
						severity: 'warn',
						title: `Pool ${pool} is running on a hot spare`,
						detail: `${describeSpares(inUse)} ${SPARE_STILL_ATTACHED_ADVICE}`,
						context: { pool, health: state, spares_in_use: inUse.map(v => v.device) },
					});
				}
				continue;
			}
			const bad = leaves.filter(v => !isSpare(v) && v.state!.toUpperCase() !== 'ONLINE');
			// A resilver in flight makes DEGRADED's "replace the failed device" the
			// one thing the operator is already doing (#289). Only DEGRADED: the
			// other states' advice is diagnosis, not a remedy to contradict.
			const replacement = state === 'DEGRADED' ? openReplacement(ctx, pool) : null;
			const advice = replacement
				? replacementAdvice(replacement)
				: (STATE_ADVICE[state] ?? `zpool reports the pool as ${state}. Check \`zpool status\` on the host.`);
			const detail = [bad.length > 0 ? describeVdevs(bad) : '', inUse.length > 0 ? describeSpares(inUse) : '', advice]
				.filter(Boolean)
				.join(' ');
			drafts.push({
				key: pool,
				severity: 'critical',
				title: `Pool ${pool} is ${state}`,
				detail,
				// Projected, not passed through: the parsed vdevs still carry
				// read/write/cksum counters despite the narrower type, and raiseAlert
				// compares serialized context — so climbing error counts would re-raise
				// the alert and emit an SSE event every poll tick.
				context: {
					pool,
					health: state,
					vdevs: bad.map(v => ({
						device: v.device,
						state: v.state,
						note: vdevNote(v.note) || undefined,
						...(v.class && v.class !== 'data' ? { class: v.class } : {}),
					})),
					...(inUse.length > 0 ? { spares_in_use: inUse.map(v => v.device) } : {}),
					...(replacement ? { resilver_started_at: replacement.started_at } : {}),
				},
			});
		}
		return drafts;
	},
};
