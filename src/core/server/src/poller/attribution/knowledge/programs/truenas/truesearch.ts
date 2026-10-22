// truesearch — 27's file indexer behind SMB Spotlight and WebShare search. Licensed, so
// it was started by hand on the 27.0.0-RC.1 rig: one process, own unit, `truesearch` user.

import type { Program } from '../../types';

export const truesearch: Program = {
	id: 'truenas-truesearch',
	label: 'TrueSearch (file indexer)',
	displayName: 'truesearch',
	category: 'indexer',
	expected: true,
	advice:
		'TrueNAS’ file indexer is scanning shares so they can be searched. It indexes SMB shares ' +
		'when Spotlight search is enabled for SMB, and WebShare shares when WebShare search is ' +
		'on. It rescans when it starts and during a nightly maintenance pass at 02:00, so a wake ' +
		'at that hour is expected. If indexing is not worth the spin-ups, turning those search ' +
		'options off removes the shares from its list.',
	sources: [
		'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/truesearch.py#L11',
		'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/truesearch.py#L124-L160',
		'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/etc_files/truesearch/config.json.py#L36-L39',
	],
	signatures: [
		{
			id: 'cgroup-anchor',
			cgroupPath: '/system.slice/truesearch.service',
			process: 'truesearch',
			verifiedIn: ['TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/truesearch.py#L11',
			],
		},
		{
			id: 'binary-argv',
			process: 'truesearch',
			commandLine: /^\/usr\/bin\/truesearch\b/,
			verifiedIn: ['TS-27.0.0-RC.1'],
		},
	],
	fixtures: {
		match: [
			{
				process: 'truesearch',
				commandLine: '/usr/bin/truesearch --config /etc/truesearch/config.json',
				cgroupPath: '/system.slice/truesearch.service',
			},
			{ process: 'truesearch', commandLine: '/usr/bin/truesearch --config /etc/truesearch/config.json' },
			{ process: 'truesearch', commandLine: '', cgroupPath: '/system.slice/truesearch.service' },
		],
		noMatch: [
			{ process: 'truesearch' },
			{ process: 'truesearch', commandLine: '/app/bin/truesearch serve', containerName: 'search' },
			{ process: 'tracker-miner-f', commandLine: '/usr/libexec/tracker-miner-fs-3' },
			{ process: 'smbd', cgroupPath: '/system.slice/truesearch.service' },
		],
	},
};
