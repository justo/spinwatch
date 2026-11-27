import type { Program } from '../../types';

export const netdata: Program = {
	id: 'netdata',
	label: 'TrueNAS reporting (Netdata)',
	displayName: 'netdata',
	category: 'poller',
	expected: true,
	advice:
		'TrueNAS uses Netdata for system metrics. It stores reporting history on the system dataset, so check that dataset’s pool placement when investigating recurring writes.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/configreportsscale/',
	signatures: [
		{
			id: 'service',
			process: 'netdata',
			cgroupPath: '/system.slice/netdata.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/netdata.py#L10',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/netdata.py#L11',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/netdata.py#L11',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/netdata/netdata.conf.mako#L34-L36',
			],
		},
		{
			id: 'python-collector',
			process: 'python.d.plugin',
			cgroupPath: '/system.slice/netdata.service',
			verifiedIn: ['TS-25.10.7'],
		},
	],
	fixtures: {
		match: [
			{ process: 'netdata', cgroupPath: '/system.slice/netdata.service' },
			{ process: 'python.d.plugin', cgroupPath: '/system.slice/netdata.service' },
		],
		noMatch: [
			{ process: 'netdata', cgroupPath: '/system.slice/other.service' },
			{ process: 'python.d.plugin', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/netdata.service' },
		],
	},
};
