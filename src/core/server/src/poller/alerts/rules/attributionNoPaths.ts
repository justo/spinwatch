import type { AlertRule, RuleDraft } from '../types';
import { probeIsRecording } from './probeUnreachable';

// Raises when fatrace is enabled but the probe reports zero watched paths —
// wakes still get recorded, but with no file attribution behind them the user
// silently loses the "who woke it" answer. The loop stamps the effective state
// into `daemon_fatrace_paths` every heartbeat: the literal string 'null' means
// fatrace is disabled (intentional — no alert), '[]' means enabled with nothing
// to watch (this alert), a non-empty array means healthy.
//
// Suppressed while probe contact is stale: watch paths come *from* the probe,
// so during an outage the empty list is a symptom of probe_unreachable, not a
// mount problem.
export const attributionNoPathsRule: AlertRule = {
	id: 'attribution_no_paths',
	evaluate(ctx): RuleDraft[] {
		const raw = ctx.config.daemon_fatrace_paths;
		if (raw === undefined) return []; // loop hasn't reported yet
		if (!probeIsRecording(ctx)) return [];

		let paths: string[] | null;
		try {
			paths = JSON.parse(raw) as string[] | null;
		} catch {
			return [];
		}
		if (paths === null) return []; // fatrace disabled — a setting, not a fault
		if (paths.length > 0) return [];

		return [
			{
				key: 'paths',
				severity: 'warn',
				title: 'Wake attribution has no watched paths',
				detail:
					"fatrace is enabled but the probe reports no watched pool mounts — wakes will be recorded without file attribution. Add each pool to SpinWatch's storage in the TrueNAS app settings; the System page lists which pools it was given.",
			},
		];
	},
};
