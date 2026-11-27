import type { Program } from '../../types';

export const containerd: Program = {
	id: 'containerd',
	label: 'Container runtime (containerd)',
	displayName: 'containerd',
	category: 'system',
	expected: true,
	advice:
		'Containerd manages container images and their lifecycle for Docker. Check for app starts, updates, or image pulls around the activity.',
	docsUrl: 'https://apps.truenas.com/getting-started/initial-setup/',
	signatures: [
		{
			id: 'service',
			process: 'containerd',
			cgroupPath: '/system.slice/containerd.service',
			verifiedIn: ['TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/docker.py#L51',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/docker.py#L54',
			],
		},
	],
	fixtures: {
		match: [{ process: 'containerd', cgroupPath: '/system.slice/containerd.service' }],
		noMatch: [
			{ process: 'containerd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/containerd.service' },
		],
	},
};
