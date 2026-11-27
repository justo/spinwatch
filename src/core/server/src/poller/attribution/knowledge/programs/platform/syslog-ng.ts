import type { Program } from '../../types';

export const syslogNg: Program = {
	id: 'syslog-ng',
	label: 'System logging (syslog-ng)',
	displayName: 'syslog-ng',
	category: 'system',
	expected: true,
	advice:
		'This daemon writes and forwards system log messages. Check System → Advanced Settings → Syslog and look for repeated messages around the activity.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/advanced/managesyslogsscale/',
	signatures: [
		{
			id: 'service',
			process: 'syslog-ng',
			cgroupPath: '/system.slice/syslog-ng.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/etc_files/syslog-ng/syslog-ng.conf.mako#L126',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/syslog-ng/conf.d/tndestinations.conf.mako#L6-L13',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/etc_files/syslog-ng/syslog-ng.conf.mako#L120',
			],
		},
	],
	fixtures: {
		match: [{ process: 'syslog-ng', cgroupPath: '/system.slice/syslog-ng.service' }],
		noMatch: [
			{ process: 'syslog-ng', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/syslog-ng.service' },
		],
	},
};
