import type { Program } from '../../types';

export const zpool: Program = {
	id: 'zpool',
	label: 'OpenZFS pool command',
	displayName: 'zpool',
	category: 'system',
	expected: true,
	advice:
		'The zpool command inspects or manages storage pools. Check the arguments to distinguish a status query from an operation such as a scrub or import.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/gettingstarted/configure/setupstoragescale/',
	signatures: [
		{
			id: 'comm',
			process: 'zpool',
			verifiedIn: ['TS-25.10.7', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: ['https://github.com/truenas/zfs/blob/TS-25.10.7/cmd/zpool/Makefile.am#L8'],
		},
	],
	fixtures: {
		match: [{ process: 'zpool' }],
		noMatch: [{ process: 'zpool-helper' }],
	},
};
