import type { Program } from '../../types';

export const zfs: Program = {
	id: 'zfs',
	label: 'OpenZFS dataset command',
	displayName: 'zfs',
	category: 'system',
	expected: true,
	advice:
		'The zfs command manages datasets, snapshots, and replication streams. Check the arguments to see what operation ran.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaletutorials/datasets/datasetsscale/',
	signatures: [
		{
			id: 'comm',
			process: 'zfs',
			verifiedIn: ['TS-25.10.7', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: ['https://github.com/truenas/zfs/blob/TS-25.10.7/cmd/zfs/Makefile.am#L2'],
		},
	],
	fixtures: {
		match: [{ process: 'zfs' }],
		noMatch: [{ process: 'zfs-helper' }],
	},
};
