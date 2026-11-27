import type { Program } from '../../types';

export const containerdShim: Program = {
	id: 'containerd-shim',
	label: 'Container runtime helper (containerd shim)',
	displayName: 'containerd-shim',
	category: 'system',
	expected: true,
	advice:
		'The shim manages a container’s process lifecycle and standard streams. Check for app starts, stops, or restarts around the activity.',
	docsUrl: 'https://github.com/containerd/containerd/blob/main/core/runtime/v2/README.md',
	signatures: [
		{
			id: 'service',
			process: 'containerd-shim',
			cgroupPath: '/system.slice/containerd.service',
			verifiedIn: ['TS-25.10.7'],
		},
	],
	fixtures: {
		match: [{ process: 'containerd-shim', cgroupPath: '/system.slice/containerd.service' }],
		noMatch: [
			{ process: 'containerd-shim', cgroupPath: '/system.slice/another.service' },
			{ process: 'containerd', cgroupPath: '/system.slice/containerd.service' },
		],
	},
};
