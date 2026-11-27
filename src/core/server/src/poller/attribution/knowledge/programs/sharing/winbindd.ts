import type { Program } from '../../types';

export const winbindd: Program = {
	id: 'winbindd',
	label: 'SMB directory lookup (Winbind)',
	displayName: 'winbindd',
	category: 'system',
	expected: true,
	advice:
		'Winbind makes Windows domain users and groups available to Samba. Check Active Directory and SMB configuration if domain lookups or permission checks recur unexpectedly.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/credentials/directoryservices/configadscale/',
	signatures: [
		{
			id: 'service',
			process: 'winbindd',
			cgroupPath: '/system.slice/winbind.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/idmap.py#L9',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/idmap.py#L9',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/idmap.py#L9',
				'https://github.com/truenas/samba/blob/TS-25.10.7/source3/winbindd/winbindd.c#L1348',
			],
		},
		{
			id: 'worker',
			// A domain name can fill the kernel's 15-byte comm before the closing bracket.
			process: /^(?:wb-idmap|wb\[(?:[^\]]{1,11}\]|[^\]]{12}))$/,
			cgroupPath: '/system.slice/winbind.service',
			verifiedIn: ['TS-25.10.7'],
			source: ['https://github.com/truenas/samba/blob/TS-25.10.7/source3/winbindd/winbindd_dual.c#L1792-L1794'],
		},
	],
	fixtures: {
		match: [
			{ process: 'winbindd', cgroupPath: '/system.slice/winbind.service' },
			{ process: 'wb-idmap', cgroupPath: '/system.slice/winbind.service' },
			{ process: 'wb[TRUENAS]', cgroupPath: '/system.slice/winbind.service' },
			{ process: 'wb[EXAMPLEDOMAI', cgroupPath: '/system.slice/winbind.service' },
		],
		noMatch: [
			{ process: 'winbindd', cgroupPath: '/system.slice/other.service' },
			{ process: 'wb-idmap', cgroupPath: '/system.slice/other.service' },
			{ process: 'wb[TRUENAS', cgroupPath: '/system.slice/winbind.service' },
			{ process: 'helper', cgroupPath: '/system.slice/winbind.service' },
		],
	},
};
