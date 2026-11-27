import type { Program } from '../../types';

export const nfsIdmapd: Program = {
	id: 'rpc-idmapd',
	label: 'NFS identity mapping (rpc.idmapd)',
	displayName: 'rpc.idmapd',
	category: 'system',
	expected: true,
	advice:
		'This helper maps NFSv4 user and group names to local IDs. If ownership looks wrong on an NFS mount, check the NFSv4 identity-mapping domain and the client configuration.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/systemsettings/services/nfsservicescreen/',
	signatures: [
		{
			id: 'service',
			process: 'rpc.idmapd',
			cgroupPath: '/system.slice/nfs-idmapd.service',
			verifiedIn: ['TS-25.10.7'],
			source: ['https://github.com/truenas/nfs-utils/blob/TS-25.10.7/systemd/nfs-idmapd.service#L11'],
		},
	],
	fixtures: {
		match: [{ process: 'rpc.idmapd', cgroupPath: '/system.slice/nfs-idmapd.service' }],
		noMatch: [
			{ process: 'rpc.idmapd', cgroupPath: '/system.slice/another.service' },
			{ process: 'helper', cgroupPath: '/system.slice/nfs-idmapd.service' },
		],
	},
};
