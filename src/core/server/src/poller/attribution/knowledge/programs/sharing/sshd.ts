import type { Program } from '../../types';

export const sshd: Program = {
	id: 'sshd',
	label: 'SSH and SFTP server',
	category: 'system',
	expected: true,
	advice:
		'OpenSSH handles remote logins and SFTP transfers. If this process is accessing a pool, check for active file transfers and SSH accounts with home directories on that pool.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/services/sshservicescale/',
	signatures: [
		{
			// 25.x only for pool access: OpenSSH 10 on 27 leaves just the listener as sshd.
			id: 'comm',
			process: 'sshd',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/service_/services/ssh.py#L10',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/service_/services/ssh.py#L10',
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/ssh.py#L10',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/etc_files/local/ssh/sshd_config.mako#L45',
			],
		},
		{
			// Logins and internal-sftp transfers, observed on the 27.0.0-RC.1 rig; logins on 27.0.0.
			id: 'session',
			process: 'sshd-session',
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
		},
	],
	fixtures: {
		match: [{ process: 'sshd' }, { process: 'sshd-session' }],
		noMatch: [{ process: 'sshd-helper' }, { process: 'sshd-auth' }],
	},
};
