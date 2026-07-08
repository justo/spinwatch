import type { AlertRule, RuleDraft } from '../types';

// Grace before declaring the probe unreachable: several poll intervals, floored
// so a short interval doesn't make a single hiccup page-worthy.
const MISSED_INTERVALS = 3;
const MIN_GRACE_SECONDS = 90;

// Raises when the poll loop has gone several intervals without a successful
// probe response. The loop stamps `probe_last_contact` on every successful
// /drives fetch and runs the engine on every tick, probe up or down — that
// decoupling is what makes this rule possible (a rule can't fire about the
// probe being down if the engine only runs after successful polls).
//
// Detail is deliberately static (no elapsed time baked in) so an ongoing outage
// is an idempotent no-op each pass rather than an update per tick; the panel
// already shows how long via raised_at.
export const probeUnreachableRule: AlertRule = {
	id: 'probe_unreachable',
	evaluate(ctx): RuleDraft[] {
		const last = intOrNull(ctx.config.probe_last_contact);
		// Never contacted: the loop is still in its startup wait — it hasn't begun
		// ticking (and running this engine) until the probe answered once.
		if (last === null) return [];

		const interval = intOr(ctx.config.poll_interval_seconds, 30);
		const grace = Math.max(MISSED_INTERVALS * interval, MIN_GRACE_SECONDS);
		if (ctx.now - last < grace) return [];

		return [
			{
				key: 'probe',
				severity: 'critical',
				title: 'Probe unreachable',
				detail: 'The poll loop is getting no response from the probe. Drive states and wakes are not being recorded.',
				context: { last_contact: last },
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
