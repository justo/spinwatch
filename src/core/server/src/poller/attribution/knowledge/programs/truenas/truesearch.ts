// truesearch — 27's file indexer behind SMB Spotlight and WebShare search. 27.0.0-RC.1 ran one
// `truesearch` process; 27.0.0 splits it into `truesearchd` (queries) and `truesearch-indexer`,
// each in its own unit. Both are licensed; their identities were caught by hand before the license check.

import type { Program } from '../../types';

const SERVICE_GA =
	'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/truesearch.py';

export const truesearch: Program = {
	id: 'truenas-truesearch',
	label: 'TrueSearch (file indexer)',
	displayName: 'truesearch',
	category: 'indexer',
	expected: true,
	advice:
		'TrueNAS’ file indexer is scanning shares so they can be searched. It indexes SMB shares ' +
		'when Spotlight search is enabled for SMB, and WebShare shares when WebShare search is ' +
		'on. If indexing is not worth the spin-ups, turning those search options off removes ' +
		'the shares from its list.',
	sources: [
		`${SERVICE_GA}#L5-L23`,
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/truesearch.py#L274-L345',
		'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/service_/services/truesearch.py#L11',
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
		{
			id: 'indexer-cgroup-anchor',
			cgroupPath: '/system.slice/truesearch-indexer.service',
			process: 'truesearch-inde',
			verifiedIn: ['TS-27.0.0'],
			source: [`${SERVICE_GA}#L5`],
		},
		{
			id: 'indexer-argv',
			process: 'truesearch-inde',
			commandLine: /^\/usr\/bin\/truesearch-indexer\b/,
			verifiedIn: ['TS-27.0.0'],
		},
		{
			id: 'daemon-cgroup-anchor',
			cgroupPath: '/system.slice/truesearchd.service',
			process: 'truesearchd',
			verifiedIn: ['TS-27.0.0'],
			source: [`${SERVICE_GA}#L20`],
		},
		{
			id: 'daemon-argv',
			process: 'truesearchd',
			commandLine: /^\/usr\/bin\/truesearchd\b/,
			verifiedIn: ['TS-27.0.0'],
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
			// 27.0.0, as observed live.
			{
				process: 'truesearch-inde',
				commandLine: '/usr/bin/truesearch-indexer',
				cgroupPath: '/system.slice/truesearch-indexer.service',
			},
			{ process: 'truesearch-inde', commandLine: '/usr/bin/truesearch-indexer' },
			{ process: 'truesearch-inde', commandLine: '', cgroupPath: '/system.slice/truesearch-indexer.service' },
			{ process: 'truesearchd', commandLine: '/usr/bin/truesearchd', cgroupPath: '/system.slice/truesearchd.service' },
			{ process: 'truesearchd', commandLine: '/usr/bin/truesearchd' },
			{ process: 'truesearchd', commandLine: '', cgroupPath: '/system.slice/truesearchd.service' },
		],
		noMatch: [
			{ process: 'truesearch' },
			{ process: 'truesearchd' },
			{ process: 'truesearch-inde' },
			{ process: 'truesearch', commandLine: '/app/bin/truesearch serve', containerName: 'search' },
			{ process: 'truesearchd', commandLine: '/app/bin/truesearchd', containerName: 'search' },
			{ process: 'tracker-miner-f', commandLine: '/usr/libexec/tracker-miner-fs-3' },
			{ process: 'smbd', cgroupPath: '/system.slice/truesearch.service' },
			{ process: 'smbd', cgroupPath: '/system.slice/truesearch-indexer.service' },
		],
	},
};
