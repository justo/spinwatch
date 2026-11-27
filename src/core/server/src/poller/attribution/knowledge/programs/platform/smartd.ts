import type { Program } from '../../types';

export const smartd: Program = {
	id: 'smartd',
	label: 'S.M.A.R.T. monitoring service',
	displayName: 'smartd',
	category: 'poller',
	expected: false,
	advice:
		'This daemon monitors drive health and can run scheduled self-tests on releases that offer the S.M.A.R.T. service. On TrueNAS 25.04, check System → Services → S.M.A.R.T. and the configured test schedules.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.04/scaletutorials/systemsettings/services/smartservicesscale/',
	signatures: [
		{
			id: 'service',
			process: 'smartd',
			cgroupPath: '/system.slice/smartmontools.service',
			verifiedIn: ['TS-25.04.2.6'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/smartd.py#L14',
				'https://github.com/truenas/scale-build/blob/TS-25.04.2.6/conf/build.manifest#L638-L639',
			],
		},
	],
	fixtures: {
		match: [{ process: 'smartd', cgroupPath: '/system.slice/smartmontools.service' }],
		noMatch: [
			{ process: 'smartd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/smartmontools.service' },
		],
	},
};
