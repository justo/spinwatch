import type { Program } from '../../types';

export const sssd: Program = {
	id: 'sssd',
	label: 'Directory identity and authentication (SSSD)',
	displayName: 'sssd',
	category: 'system',
	expected: true,
	advice:
		'SSSD looks up and caches directory users and groups for authentication and permissions. Check the directory service configuration if those lookups repeatedly fail.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/credentials/directoryservices/',
	signatures: [
		{
			id: 'service',
			process: 'sssd',
			cgroupPath: '/system.slice/sssd.service',
			verifiedIn: ['TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/sssd.py#L4-L7',
				'https://github.com/truenas/sssd/blob/TS-25.10.7/src/sysv/systemd/sssd.service.in#L13',
			],
		},
		{
			id: 'directory-workers',
			process: ['sssd_be', 'sssd_nss'],
			cgroupPath: '/system.slice/sssd.service',
			verifiedIn: ['TS-25.10.7'],
			source: [
				'https://github.com/truenas/sssd/blob/TS-25.10.7/src/monitor/monitor.c#L1003',
				'https://github.com/truenas/sssd/blob/TS-25.10.7/src/monitor/monitor.c#L1162',
			],
		},
	],
	fixtures: {
		match: [
			{ process: 'sssd', cgroupPath: '/system.slice/sssd.service' },
			{ process: 'sssd_be', cgroupPath: '/system.slice/sssd.service' },
			{ process: 'sssd_nss', cgroupPath: '/system.slice/sssd.service' },
		],
		noMatch: [
			{ process: 'sssd', cgroupPath: '/system.slice/another.service' },
			{ process: 'sssd_be', cgroupPath: '/system.slice/another.service' },
			{ process: 'helper', cgroupPath: '/system.slice/sssd.service' },
		],
	},
};
