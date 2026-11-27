import type { Program } from '../../types';

export const dockerd: Program = {
	id: 'dockerd',
	label: 'Docker engine (TrueNAS Apps)',
	displayName: 'dockerd',
	category: 'system',
	expected: true,
	advice:
		'Docker manages TrueNAS app containers and stores its data on the selected Apps pool. Pulling images and starting or updating apps can cause activity there.',
	docsUrl: 'https://apps.truenas.com/getting-started/initial-setup/',
	signatures: [
		{
			id: 'service',
			process: 'dockerd',
			cgroupPath: '/system.slice/docker.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/docker.py#L11',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/docker.py#L16',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/docker.py#L16',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/docker/daemon.json.py#L21-L23',
			],
		},
	],
	fixtures: {
		match: [{ process: 'dockerd', cgroupPath: '/system.slice/docker.service' }],
		noMatch: [
			{ process: 'dockerd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/docker.service' },
		],
	},
};
