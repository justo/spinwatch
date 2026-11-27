import type { Program } from '../../types';

export const smartctl: Program = {
	id: 'smartctl',
	label: 'S.M.A.R.T. disk utility (smartctl)',
	category: 'poller',
	expected: false,
	advice:
		'smartctl reads drive health information or starts a self-test. Check the command and schedule to distinguish a health query from a test.',
	docsUrl: 'https://www.truenas.com/docs/scale/25.10/scaleuireference/systemsettings/advancedsettingsscreen/',
	signatures: [
		{
			id: 'comm',
			process: 'smartctl',
			verifiedIn: ['TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/utils/disks_/disk_class.py#L310-L337',
			],
		},
	],
	fixtures: {
		match: [{ process: 'smartctl' }],
		noMatch: [{ process: 'smartctl-helper' }],
	},
};
