import type { Program } from '../../types';

export const chronyd: Program = {
	id: 'chronyd',
	label: 'Network time synchronization (Chrony)',
	displayName: 'chronyd',
	category: 'system',
	expected: true,
	advice:
		'Chrony keeps the NAS clock in sync with NTP servers. Check the configured time servers if synchronization repeatedly fails.',
	docsUrl: 'https://chrony-project.org/doc/4.3/chronyd.html',
	signatures: [
		{
			id: 'service',
			process: 'chronyd',
			cgroupPath: '/system.slice/chrony.service',
			verifiedIn: ['TS-25.10.7'],
			source: ['https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/debian/control#L82'],
		},
	],
	fixtures: {
		match: [{ process: 'chronyd', cgroupPath: '/system.slice/chrony.service' }],
		noMatch: [
			{ process: 'chronyd', cgroupPath: '/system.slice/another.service' },
			{ process: 'helper', cgroupPath: '/system.slice/chrony.service' },
		],
	},
};
