import type { Program } from '../../types';

export const proftpd: Program = {
	id: 'proftpd',
	label: 'FTP server (ProFTPD)',
	displayName: 'proftpd',
	category: 'system',
	expected: true,
	advice:
		'ProFTPD reads and writes files for FTP clients. Check the FTP service in System → Services and the home dataset assigned to the connecting user.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/services/ftpservicescale/',
	signatures: [
		{
			id: 'service',
			process: 'proftpd',
			cgroupPath: '/system.slice/proftpd.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/ftp.py#L10',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/ftp.py#L11',
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/ftp.py#L11',
			],
		},
	],
	fixtures: {
		match: [{ process: 'proftpd', cgroupPath: '/system.slice/proftpd.service' }],
		noMatch: [
			{ process: 'proftpd', cgroupPath: '/system.slice/other.service' },
			{ process: 'helper', cgroupPath: '/system.slice/proftpd.service' },
		],
	},
};
