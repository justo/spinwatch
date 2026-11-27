import type { Program } from '../../types';

export const gssd: Program = {
	id: 'rpc-gssd',
	label: 'NFS Kerberos helper (rpc.gssd)',
	displayName: 'rpc.gssd',
	category: 'system',
	expected: true,
	advice:
		'This NFS helper provides Kerberos credentials to the kernel for authenticated NFS connections. Check the NFS and Kerberos configuration for recurring authentication activity.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/systemsettings/services/nfsservicescreen/',
	signatures: [
		{
			id: 'service',
			process: 'rpc.gssd',
			cgroupPath: '/system.slice/rpc-gssd.service',
			verifiedIn: ['TS-25.10.7'],
			source: ['https://github.com/truenas/nfs-utils/blob/TS-25.10.7/systemd/rpc-gssd.service.in#L14'],
		},
	],
	fixtures: {
		match: [{ process: 'rpc.gssd', cgroupPath: '/system.slice/rpc-gssd.service' }],
		noMatch: [
			{ process: 'rpc.gssd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/rpc-gssd.service' },
		],
	},
};
