import type { ManagedCronJob, ManagedPlan } from '@spinwatch/shared';
import { remedyTag } from '../tag';

const ID = 'truenas-spindown';
const tagged = (what: string) => `${remedyTag(ID)} managed: ${what} (NAS-137887)`;

const UNLOAD =
	'for attempt in 1 2 3 4 5; do [ ! -d /sys/module/drivetemp ] && break; modprobe -r drivetemp 2>/dev/null && break; sleep 2; done;';

// The command itself respects the NAS's local SMART window, including a manual run.
export const MANAGED_CRON_COMMAND = `{ PATH=/usr/sbin:/usr/bin:/sbin:/bin; ${UNLOAD} smart=0; if clock=$(date +%u:%H); then case "$clock" in 7:02|7:03) smart=1;; *) midclt call alert.block_source SMART 4000 && smart=1;; esac; fi; [ ! -d /sys/module/drivetemp ] && [ "$smart" = 1 ]; }`;

export const MANAGED_INIT_COMMAND = `{ PATH=/usr/sbin:/usr/bin:/sbin:/bin; ${UNLOAD} [ ! -d /sys/module/drivetemp ]; }`;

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
			{ command: MANAGED_INIT_COMMAND, when: 'POSTINIT', timeout: 60, comment: tagged('unload drivetemp at boot') },
		],
		cron_jobs: [
			cron('hourly, Monday to Saturday', '*', '1-6'),
			cron('hourly on Sunday, preserving the SMART window', '*', '0'),
		],
		run_after_apply: [0],
	};
}
