import type { Program } from '../../types';

export const midclt: Program = {
	id: 'midclt',
	label: 'TrueNAS middleware command line',
	displayName: 'midclt',
	category: 'system',
	expected: true,
	advice:
		'midclt calls the TrueNAS API from the shell or a scheduled job. The captured command can show which API method was requested.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/advanced/managecronjobsscale/',
	signatures: [
		{
			id: 'comm',
			process: 'midclt',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/etc_files/cron.d/middlewared.mako#L12-L21',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/cron.d/middlewared.mako#L12-L21',
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/etc_files/cron.d/middlewared.mako#L12-L21',
			],
		},
	],
	fixtures: {
		match: [{ process: 'midclt' }],
		noMatch: [{ process: 'midclt-helper' }],
	},
};
