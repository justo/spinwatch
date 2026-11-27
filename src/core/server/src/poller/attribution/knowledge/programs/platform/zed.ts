import type { Program } from '../../types';

export const zed: Program = {
	id: 'zed',
	label: 'ZFS event daemon (ZED)',
	displayName: 'zed',
	category: 'system',
	expected: true,
	advice:
		'ZED reacts to notifications from ZFS and runs event handlers. Check the nearby ZFS events for the underlying pool activity, such as a scrub or a device state change.',
	docsUrl: 'https://openzfs.github.io/openzfs-docs/man/master/8/zed.8.html',
	signatures: [
		{
			id: 'service',
			process: 'zed',
			cgroupPath: '/system.slice/zfs-zed.service',
			verifiedIn: ['TS-25.10.7'],
			source: ['https://github.com/truenas/zfs/blob/TS-25.10.7/etc/systemd/system/zfs-zed.service.in#L8'],
		},
	],
	fixtures: {
		match: [{ process: 'zed', cgroupPath: '/system.slice/zfs-zed.service' }],
		noMatch: [
			{ process: 'zed', cgroupPath: '/system.slice/another.service' },
			{ process: 'logger', cgroupPath: '/system.slice/zfs-zed.service' },
		],
	},
};
