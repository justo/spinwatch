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
			return e.outcome === 'raises' || (e.outcome === 'not_recording' && e.qualifyingSeconds !== null);
		}
		return SPINDOWN_CAUSES.has(e.cause) && e.count > 0;
	});
}

export const spindown: Remedy = {
	id: 'truenas-spindown',
	title: 'TrueNAS 25.10 spin-down workaround',
	summary: 'Stops the temperature reads and SMART alert checks that keep HDDs awake on TrueNAS 25.10.',
	targets: [{ release: '25.10', verifiedIn: 'TS-25.10.7' }],
	changes: [
		'Unloads the drivetemp driver at boot and hourly.',
		'Pauses SMART alert checks, except Sunday 02:00–03:59.',
		'Adds one Init/Shutdown script and one cron job.',
	],
	costs: [
		'No SATA disk temperatures in TrueNAS.',
		'SMART health alerts only weekly.',
		'Opening Storage › Disks still wakes every HDD.',
	],
	links: [{ label: 'NAS-137887 (upstream bug)', url: 'https://ixsystems.atlassian.net/browse/NAS-137887' }],
	applies: spindownApplies,
	notOffered: 'Not yet observed on your drives.',
	plan: planSpindown,
	status: spindownStatus,
	managedPlan: managedSpindown,
};
