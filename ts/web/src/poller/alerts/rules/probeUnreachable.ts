import type { AlertContext, AlertRule, RuleDraft } from '../types';

// Grace before declaring the probe unreachable: several poll intervals, floored
// so a short interval doesn't make a single hiccup page-worthy.
const MISSED_INTERVALS = 3;
const MIN_GRACE_SECONDS = 90;

// probeContactIsFresh reports whether the probe answered a /drives poll within
// the grace window. Rules that diagnose probe-derived facts (watch paths,
// attribution endpoint health) use this to stay silent while the probe itself
// is the problem — probe_unreachable already covers that condition, and piling
// secondary diagnoses on top of an outage is noise.
export function probeContactIsFresh(ctx: AlertContext): boolean {
	const last = intOrNull(ctx.config.probe_last_contact);
	if (last === null) return false;
	const interval = intOr(ctx.config.poll_interval_seconds, 30);
	return ctx.now - last < Math.max(MISSED_INTERVALS * interval, MIN_GRACE_SECONDS);
}

// probeIsRecording reports whether the probe is both reachable *and* able to do
// its job — the guard every rule that reads recorded data actually needs.
//
// Diagnostic mode (#33) is what forces the distinction. A probe that fails its
// host checks keeps answering /health, so contact stays fresh, but it serves 503
// on /drives and the poll loop records nothing. Every timestamp then ages
// exactly as it does during an outage — so a rule guarded only on freshness
// would conclude the hardware is gone (drive_vanished), or that pools stopped
// sleeping, when the real story is "the probe cannot run". That story belongs to
// probe_incompatible alone, the same way an outage belongs to probe_unreachable.
//
// Rules that diagnose the probe itself (probe_unreachable, probe_incompatible)
// must keep using probeContactIsFresh — they exist to fire in exactly these
// states.
export function probeIsRecording(ctx: AlertContext): boolean {
	if (!probeContactIsFresh(ctx)) return false;
	// Absent means no verdict (a probe predating #33), which is not a reason to
	// go silent. Only an explicit failing verdict suppresses.
	return ctx.config.probe_compat_ok !== '0';
}

// Raises when the poll loop has gone several intervals without a successful
// probe response. The loop stamps `probe_last_contact` on every successful
// /drives fetch and the engine runs on its own schedule from process start,
// probe up or down — that decoupling is what makes this rule possible (a rule
// can't fire about the probe being down if evaluation waits on the probe).
//
// Detail is deliberately static (no elapsed time baked in) so an ongoing outage
// is an idempotent no-op each pass rather than an update per tick; the panel
// already shows how long via raised_at.
export const probeUnreachableRule: AlertRule = {
	id: 'probe_unreachable',
	evaluate(ctx): RuleDraft[] {
		// Never contacted (fresh DB): the loop is still in its first startup wait —
		// there is no baseline to be stale against, so stay silent.
		if (intOrNull(ctx.config.probe_last_contact) === null) return [];
		if (probeContactIsFresh(ctx)) return [];

		return [
			{
				key: 'probe',
				severity: 'critical',
				title: 'Probe unreachable',
				detail: 'The poll loop is getting no response from the probe. Drive states and wakes are not being recorded.',
				context: { last_contact: intOrNull(ctx.config.probe_last_contact) },
			},
		];
	},
};

function intOrNull(v: string | undefined): number | null {
	if (!v) return null;
	const n = parseInt(v, 10);
	return Number.isFinite(n) && n > 0 ? n : null;
}

function intOr(v: string | undefined, fallback: number): number {
	return intOrNull(v) ?? fallback;
}
