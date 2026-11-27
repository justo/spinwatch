import type { Program } from '../../types';

export const nmbd: Program = {
	id: 'nmbd',
	label: 'NetBIOS name service (Samba)',
	displayName: 'nmbd',
	category: 'system',
	expected: true,
	advice:
		'Samba uses this daemon for legacy NetBIOS discovery and name resolution. Check Network → Global Configuration → Service Announcement if you are investigating legacy SMB discovery.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/network/globalconfigurationscreens/',
	signatures: [
		{
			id: 'service',
			process: 'nmbd',
			cgroupPath: '/system.slice/nmbd.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/netbios.py#L7',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/netbios.py#L8',
				'https://github.com/truenas/samba/blob/TS-25.10.7/source3/nmbd/nmbd.c#L939',
			],
		},
	],
	fixtures: {
		match: [{ process: 'nmbd', cgroupPath: '/system.slice/nmbd.service' }],
		noMatch: [
			{ process: 'nmbd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/nmbd.service' },
		],
	},
};
