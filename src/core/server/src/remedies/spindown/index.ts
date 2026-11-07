import { managedSpindown } from '@spinwatch/shared';
import type { Evidence, Remedy } from '../types';
import { planSpindown } from './plan';
import { spindownStatus } from './status';

// The causes #404 will name for the two middleware behaviours this stops.
export const SPINDOWN_CAUSES = new Set(['temperature_read', 'smart_alert']);

// Whether a drive is affected depends on its model (an IronWolf Pro ignores the
// temperature read), so only a drive's own evidence counts: a #409 stretch past
// the bar, raised or measured before a pause, or a #404 attribution to these reads.
export function spindownApplies(evidence: Evidence[]): Evidence[] {
	return evidence.filter(e => {
		if (e.kind === 'timer_reset') {
			// A drive whose own timer outlasts the stretch was waiting on it, not being reset.
			if (e.driveTimerSeconds !== null && e.qualifyingSeconds !== null && e.driveTimerSeconds >= e.qualifyingSeconds) {
				return false;
			}
			return e.outcome === 'raises' || (e.outcome === 'not_recording' && e.qualifyingSeconds !== null);
		}
		return SPINDOWN_CAUSES.has(e.cause) && e.count > 0;
	});
}

export const spindown: Remedy = {
	id: 'truenas-spindown',
	title: 'TrueNAS 25.10 spin-down workaround',
	summary:
		'Two TrueNAS 25.10 middleware behaviours keep some HDDs from ever sleeping: a temperature read every few minutes that some models treat as activity, and a SMART alert check every 90 minutes that wakes sleeping drives. A small script stops both.',
	targets: [{ release: '25.10', verifiedIn: 'TS-25.10.7' }],
	changes: [
		'Unloads the drivetemp kernel driver at boot and every hour, which stops the temperature reads.',
		'Pauses TrueNAS’s SMART alert source for about 67 minutes every hour, except Sunday 02:00–03:59, so the check still runs weekly.',
		'Adds one Init/Shutdown script and one cron job, and logs each run under the tag “spindown”.',
	],
	costs: [
		'No SATA disk temperatures in TrueNAS.',
		'SMART health alerts only weekly. Consider a short SMART self-test in the same Sunday 02:00–03:59 window.',
		'Opening Storage › Disks still issues raw reads and wakes every HDD.',
	],
	links: [
		{ label: 'NAS-137887 (upstream bug)', url: 'https://ixsystems.atlassian.net/browse/NAS-137887' },
		{ label: 'SpinWatch #424', url: 'https://github.com/justo/spinwatch/issues/424' },
	],
	applies: spindownApplies,
	notOffered: 'No drive shows its idle timer being reset, so there is nothing for this to fix.',
	plan: planSpindown,
	status: spindownStatus,
	managedPlan: managedSpindown,
};
