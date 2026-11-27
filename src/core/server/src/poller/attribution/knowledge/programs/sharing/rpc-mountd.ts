import type { Program } from '../../types';

export const mountd: Program = {
	id: 'rpc-mountd',
	label: 'NFS mount daemon',
	displayName: 'rpc.mountd',
	category: 'system',
	expected: true,
	advice:
		'This NFS helper handles mount requests and supplies export information to the kernel NFS server. Check configured NFS shares and their clients if the same export activity keeps recurring.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/systemsettings/services/nfsservicescreen/',
	signatures: [
		{
			id: 'service',
			process: 'rpc.mountd',
			cgroupPath: '/system.slice/nfs-mountd.service',
			verifiedIn: ['TS-25.10.7'],
			source: ['https://github.com/truenas/nfs-utils/blob/TS-25.10.7/systemd/nfs-mountd.service#L13'],
		},
	],
	fixtures: {
		match: [{ process: 'rpc.mountd', cgroupPath: '/system.slice/nfs-mountd.service' }],
		noMatch: [
			{ process: 'rpc.mountd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/nfs-mountd.service' },
		],
	},
};
