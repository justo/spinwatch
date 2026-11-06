import type { ManagedCronJob, ManagedPlan } from '@spinwatch/shared';
import { remedyTag } from '../tag';

const ID = 'truenas-spindown';
const tagged = (what: string) => `${remedyTag(ID)} managed: ${what} (NAS-137887)`;

// Braced so the cron's hide-output redirects cover both commands (#429).
// UNVALIDATED(#439): that this runs as root from cron and unloads the driver. Wrong, and
// the job still reads SUCCESS; status then shows the driver loaded and the fix `partial`.
export const MANAGED_CRON_COMMAND =
	'{ PATH=/usr/sbin:/usr/bin:/sbin:/bin; modprobe -r drivetemp; midclt call alert.block_source SMART 4000; }';

const cron = (description: string, hour: string, dow: string): ManagedCronJob => ({
	command: MANAGED_CRON_COMMAND,
	description: tagged(description),
	user: 'root',
	schedule: { minute: '0', hour, dom: '*', month: '*', dow },
});

// No script file: three entries. Sunday 02:00–03:59 is left for the weekly SMART check.
export function managedSpindown(): ManagedPlan {
	return {
		remedy: ID,
		init_scripts: [
			{ command: 'modprobe -r drivetemp', when: 'POSTINIT', timeout: 60, comment: tagged('unload drivetemp at boot') },
		],
		cron_jobs: [
			cron('hourly, Monday to Saturday', '*', '1-6'),
			cron('hourly on Sunday, outside the SMART window', '0,1,4-23', '0'),
		],
		run_after_apply: [0],
	};
}
