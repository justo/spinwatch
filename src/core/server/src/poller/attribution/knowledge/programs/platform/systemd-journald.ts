import type { Program } from '../../types';

export const journald: Program = {
	id: 'systemd-journald',
	label: 'System journal (systemd-journald)',
	displayName: 'systemd-journald',
	category: 'system',
	expected: true,
	advice:
		'This daemon collects and stores system and service logs. Check for repeated messages around the activity and where the journal stores its files.',
	docsUrl: 'https://www.freedesktop.org/software/systemd/man/latest/systemd-journald.service.html',
	signatures: [
		{
			id: 'service',
			process: 'systemd-journal',
			cgroupPath: '/system.slice/systemd-journald.service',
			verifiedIn: ['TS-25.10.7'],
		},
	],
	fixtures: {
		match: [{ process: 'systemd-journal', cgroupPath: '/system.slice/systemd-journald.service' }],
		noMatch: [
			{ process: 'systemd-journal', cgroupPath: '/system.slice/another.service' },
			{ process: 'helper', cgroupPath: '/system.slice/systemd-journald.service' },
		],
	},
};
