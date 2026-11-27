import type { Program } from '../../types';

export const statd: Program = {
	id: 'rpc-statd',
	label: 'NFS lock recovery (rpc.statd)',
	displayName: 'rpc.statd',
	category: 'system',
	expected: true,
	advice:
		'This NFS helper tracks client status for NFSv2/v3 lock recovery. It can update its state when clients connect or recover from a restart.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/systemsettings/services/nfsservicescreen/',
	signatures: [
		{
			id: 'service',
			process: 'rpc.statd',
			cgroupPath: '/system.slice/rpc-statd.service',
			verifiedIn: ['TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/nfs.py#L42-L48',
				'https://github.com/truenas/nfs-utils/blob/TS-25.10.7/systemd/rpc-statd.service#L17',
			],
		},
	],
	fixtures: {
		match: [{ process: 'rpc.statd', cgroupPath: '/system.slice/rpc-statd.service' }],
		noMatch: [
			{ process: 'rpc.statd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/rpc-statd.service' },
		],
	},
};
