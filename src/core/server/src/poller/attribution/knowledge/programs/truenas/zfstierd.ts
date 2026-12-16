// truenas_zfstierd — 27's dataset tiering daemon. Rewrites run in-process (no `zfs`
// child), so its unit holds one program. Unit, argv and the 15-char comm were observed
// on 27.0.0-RC.1 and 27.0.0; the package has no public repo, so only middlewared's side is cited.

import type { Program } from '../../types';

export const zfstierd: Program = {
	id: 'truenas-zfstierd',
	label: 'TrueNAS ZFS tiering (truenas_zfstierd)',
	displayName: 'truenas_zfstierd',
	category: 'system',
	expected: true,
	advice:
		'TrueNAS’ dataset tiering daemon is rewriting files so their data moves between the ' +
		'pool’s ordinary vdevs and its special (flash) vdev. A rewrite job reads and rewrites ' +
		'every file in the dataset it was started for, so the drives behind it stay busy until ' +
		'the job finishes. It is a one-off migration rather than a schedule: once the job ' +
		'completes, the wakes should stop. Tiering is a licensed feature and is off unless it ' +
		'was turned on.',
	sources: [
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/truenas_zfstierd.py#L7',
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/zfs/tier.py#L387',
	],
	signatures: [
		{
			id: 'cgroup-anchor',
			cgroupPath: '/system.slice/truenas_zfstierd.service',
			process: ['truenas_zfstier', 'python3'],
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/truenas_zfstierd.py#L7',
			],
		},
		{
			id: 'interpreter-argv',
			process: 'truenas_zfstier',
			commandLine: /\/truenas_zfstierd\b/,
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
		},
	],
	fixtures: {
		match: [
			{
				process: 'truenas_zfstier',
				commandLine: '/usr/bin/python3 /usr/bin/truenas_zfstierd',
				cgroupPath: '/system.slice/truenas_zfstierd.service',
			},
			{ process: 'truenas_zfstier', commandLine: '/usr/bin/python3 /usr/bin/truenas_zfstierd' },
			{ process: 'python3', commandLine: '', cgroupPath: '/system.slice/truenas_zfstierd.service' },
		],
		noMatch: [
			{ process: 'truenas_zfstier' },
			{ process: 'zfs', commandLine: 'zfs rewrite -r /mnt/tank/media' },
			{ process: 'python3', commandLine: '/usr/bin/python3 /app/truenas_zfstierd_mock.py' },
			{ process: 'rsync', cgroupPath: '/system.slice/truenas_zfstierd.service' },
		],
	},
};
