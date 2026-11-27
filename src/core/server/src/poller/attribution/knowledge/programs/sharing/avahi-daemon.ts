import type { Program } from '../../types';

export const avahi: Program = {
	id: 'avahi-daemon',
	label: 'Multicast DNS discovery (Avahi)',
	displayName: 'avahi-daemon',
	category: 'system',
	expected: false,
	advice:
		'Avahi advertises TrueNAS services on the local network using multicast DNS. Check Network → Global Configuration → Service Announcement for the advertised services.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/network/globalconfigurationscreens/',
	signatures: [
		{
			id: 'service',
			process: 'avahi-daemon',
			cgroupPath: '/system.slice/avahi-daemon.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/mdns.py#L10',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/mdns.py#L11',
			],
		},
	],
	fixtures: {
		match: [{ process: 'avahi-daemon', cgroupPath: '/system.slice/avahi-daemon.service' }],
		noMatch: [
			{ process: 'avahi-daemon', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/avahi-daemon.service' },
		],
	},
};
