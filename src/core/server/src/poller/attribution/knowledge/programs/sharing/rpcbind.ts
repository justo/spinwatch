import type { Program } from '../../types';

export const rpcbind: Program = {
	id: 'rpcbind',
	label: 'RPC service lookup (rpcbind)',
	displayName: 'rpcbind',
	category: 'system',
	expected: true,
	advice:
		'rpcbind tells clients which ports RPC services use. NFSv3 clients can query it when connecting to the server.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/systemsettings/services/nfsservicescreen/',
	signatures: [
		{
			id: 'service',
			process: 'rpcbind',
			cgroupPath: '/system.slice/rpcbind.service',
			verifiedIn: ['TS-25.10.7'],
			source: ['https://github.com/truenas/nfs-utils/blob/TS-25.10.7/systemd/nfs-server.service#L6-L12'],
		},
	],
	fixtures: {
		match: [{ process: 'rpcbind', cgroupPath: '/system.slice/rpcbind.service' }],
		noMatch: [
			{ process: 'rpcbind', cgroupPath: '/system.slice/another.service' },
			{ process: 'helper', cgroupPath: '/system.slice/rpcbind.service' },
		],
	},
};
