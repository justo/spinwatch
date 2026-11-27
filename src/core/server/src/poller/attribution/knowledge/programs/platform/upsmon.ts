import type { Program } from '../../types';

export const upsmon: Program = {
	id: 'upsmon',
	label: 'UPS monitor (Network UPS Tools)',
	displayName: 'upsmon',
	category: 'poller',
	expected: false,
	advice:
		'UPS monitoring checks power and battery status and coordinates shutdown when required. See System → Services → UPS for the configured device and monitoring mode.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/services/upsservicesscale/',
	signatures: [
		{
			id: 'service',
			process: 'upsmon',
			cgroupPath: '/system.slice/nut-monitor.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/ups.py#L7',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/ups.py#L7',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/ups.py#L9',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/ups.py#L289',
			],
		},
	],
	fixtures: {
		match: [{ process: 'upsmon', cgroupPath: '/system.slice/nut-monitor.service' }],
		noMatch: [
			{ process: 'upsmon', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/nut-monitor.service' },
		],
	},
};
