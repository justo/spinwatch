import { activeAlertsForRule } from '../../../db/queries/alerts';
import { readCaptureStatus } from '../../../db/queries/captureCoverage';
import { readConfig } from '../../loop/config';
import type { AlertContext, AlertRule, RuleDraft } from '../types';

// A normal boot reaches active within about two polls: one may find discovery pending and skip
// /drives, the next delivers exclude_pools and the attach takes seconds. The 180s floor outlasts the
// probe's 90s discovery grace, so a probe with no key reads as probe_incompatible first.
export const CAPTURE_START_GRACE_FLOOR_SECONDS = 180;

export function captureStartGraceSeconds(ctx: AlertContext): number {
	const poll = ctx.pollIntervalSeconds ?? readConfig(ctx.db).pollIntervalSeconds;
	return Math.max(CAPTURE_START_GRACE_FLOOR_SECONDS, 2 * poll + 60);
}

const CONSEQUENCE =
	"Wake causes and process activity aren't recorded; power states still are. If this doesn't clear, fix the cause and restart SpinWatch.";

// eBPF is the only activity capture (#687). A start is timed by the last /info sample, not now. It
// defers to an active probe alert, and clears without dwell so it never outlives an outage or
// diagnostic mode, where probe_unreachable or probe_incompatible speak and power states stop too.
export const captureUnavailableRule: AlertRule = {
	id: 'capture_unavailable',
	clearWithoutDwell: true,
	evaluate(ctx): RuleDraft[] {
		if (ctx.config.probe_compat_ok === '0') return [];
		const status = readCaptureStatus(ctx.config, ctx.now);
		if (!status || status.state === 'active') return [];
		if (['probe_unreachable', 'probe_incompatible'].some(id => activeAlertsForRule(ctx.db, id).length > 0)) return [];
		let lead: string;
		if (status.state === 'unavailable') {
			lead = status.reason ? `eBPF capture is unavailable: ${status.reason}.` : 'eBPF capture is unavailable.';
		} else {
			const { state_since: since, sampled_at: sampled } = status;
			if (since === undefined || sampled === undefined || sampled - since < captureStartGraceSeconds(ctx)) return [];
			lead = `eBPF capture has not started${status.reason ? `: ${status.reason}` : ''}.`;
		}
		return [
			{
				key: 'capture',
				severity: 'warn',
				title: 'Activity capture unavailable',
				detail: `${lead} ${CONSEQUENCE}`,
				context: { state: status.state, reason: status.reason ?? null },
			},
		];
	},
};
