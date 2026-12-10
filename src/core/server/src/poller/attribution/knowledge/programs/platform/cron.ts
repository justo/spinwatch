import type { Program } from '../../types';

export const cron: Program = {
	id: 'cron',
	label: 'Scheduled jobs (cron)',
	displayName: 'cron',
	category: 'system',
	expected: true,
	advice:
		'cron starts scheduled jobs. Use the recorded time and command to find the task that ran, including jobs under System → Advanced Settings → Cron Jobs.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/advanced/managecronjobsscale/',
	signatures: [
		{
			id: 'service',
			process: 'cron',
			cgroupPath: '/system.slice/cron.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/etc_files/cron.d/middlewared.mako#L12-L21',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/cron.d/middlewared.mako#L12-L21',
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/etc_files/cron.d/middlewared.mako#L12-L21',
			],
		},
	],
	fixtures: {
		match: [{ process: 'cron', cgroupPath: '/system.slice/cron.service' }],
		noMatch: [
			{ process: 'cron', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/cron.service' },
		],
	},
};
