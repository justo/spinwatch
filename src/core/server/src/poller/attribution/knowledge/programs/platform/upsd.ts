import type { Program } from '../../types';

export const upsd: Program = {
	id: 'upsd',
	label: 'UPS status server (Network UPS Tools)',
	displayName: 'upsd',
	category: 'poller',
	expected: false,
	advice:
		'This daemon shares UPS status with monitoring clients. See System → Services → UPS for the configured monitoring mode.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/services/upsservicesscale/',
	signatures: [
		{
			id: 'service',
			process: 'upsd',
			cgroupPath: '/system.slice/nut-server.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/ups.py#L20',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/ups.py#L20',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/ups.py#L34',
			],
		},
	],
	fixtures: {
		match: [{ process: 'upsd', cgroupPath: '/system.slice/nut-server.service' }],
		noMatch: [
			{ process: 'upsd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/nut-server.service' },
		],
	},
};
