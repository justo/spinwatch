import type { AlertContext, AlertRule, RuleDraft } from '../types';
import { probeContactIsFresh } from './probeUnreachable';

// One check from the probe's startup preflight report, as persisted by the poll
// loop into config.probe_compat_checks.
type CompatCheck = {
	name: string;
	required: string;
	found: string;
	status: 'ok' | 'warn' | 'fail';
	detail: string;
};

// Raises when the probe's host does not meet the probe's requirements — a
// missing or too-old host binary, a denied capability, an unmounted path (#33).
//
// This is the diagnosis probe_unreachable cannot make. Since #147 the probe runs
// the *host's* zfs/zpool/blkid/hdparm/journalctl, so the host's install is part
// of the contract, and the worst case is silent: an OpenZFS older than 2.3.0
// makes `zfs mount -j` return nothing rather than fail, which looks exactly like
// a NAS with no pools imported.
//
// Severity follows the probe's own grading. A `fail` means a core dependency is
// gone and the probe is in diagnostic mode — it is up, but recording nothing.
// A `warn` means a feature is degraded (no journal attribution, no force-sleep,
// coarse power states) while monitoring continues.
export const probeIncompatibleRule: AlertRule = {
	id: 'probe_incompatible',
	evaluate(ctx): RuleDraft[] {
		// Defer to probe_unreachable. A probe we cannot reach tells us nothing
		// about the host, and the compat state we hold is a snapshot from
		// whenever it last answered — stale by definition. Diagnostic mode is
		// *not* this case: the probe answers /health, so contact stays fresh and
		// this rule is the one that speaks.
		if (!probeContactIsFresh(ctx)) return [];

		// No verdict at all: either the poll loop has never completed a tick, or
		// the probe predates #33 and sends no compat block.
		const verdict = ctx.config.probe_compat_ok;
		if (verdict === undefined) return [];

		const checks = parseChecks(ctx.config.probe_compat_checks);
		const failed = checks.filter(c => c.status === 'fail');
		const warned = checks.filter(c => c.status === 'warn');

		if (verdict === '0') {
			return [
				{
					key: 'probe',
					severity: 'critical',
					title: 'Probe host is incompatible',
					detail: failed.length
						? `The probe cannot run against this host: ${describe(failed)}. It is up but recording nothing until this is fixed.`
						: 'The probe failed its startup checks and is running in diagnostic mode. It is up but recording nothing until this is fixed.',
					context: { failed: failed.map(c => c.name), checks },
				},
			];
		}

		if (warned.length > 0) {
			return [
				{
					key: 'probe',
					severity: 'warning',
					title: 'Probe host is missing optional dependencies',
					detail: `Monitoring is working, but some features are degraded: ${describe(warned)}.`,
					context: { warned: warned.map(c => c.name), checks },
				},
			];
		}

		return [];
	},
};

// describe renders checks as "zfs (needs >=2.3.0, found 2.2.2)" — the required
// and found values are the whole diagnosis, so they belong in the alert text
// rather than only in the context blob.
function describe(checks: CompatCheck[]): string {
	return checks
		.map(c => {
			const found = c.found === '' ? 'not found' : `found ${c.found}`;
			return c.required ? `${c.name} (needs ${c.required}, ${found})` : c.name;
		})
		.join(', ');
}

function parseChecks(raw: string | undefined): CompatCheck[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as CompatCheck[]) : [];
	} catch {
		// A corrupt config value must not take the whole alert pass down — the
		// verdict alone is still actionable.
		return [];
	}
}
