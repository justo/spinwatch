// TrueNAS' snapshot/replication process. 25.x sets a long process title whose
// comm is truncated to 15 bytes; 27 sets a shorter name explicitly. Both move
// to the root cgroups after naming themselves, so a middlewared.service guard
// would miss them. Match the source-defined names, not arbitrary unit children.

import type { Program } from '../../types';

export const zettarepl: Program = {
	id: 'zettarepl',
	label: 'TrueNAS snapshot and replication (zettarepl)',
	displayName: 'zettarepl',
	category: 'system',
	expected: true,
	advice:
		'TrueNAS’ snapshot and replication engine runs periodic snapshot and replication ' +
		'tasks. Check the configured tasks and their schedules when this activity is ' +
		'keeping drives awake.',
	sources: [
		'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/zettarepl.py#L152-L154',
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/zettarepl.py#L152-L155',
	],
	signatures: [
		{
			id: 'worker-title-25',
			process: 'middlewared (ze',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/zettarepl.py#L152',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/zettarepl.py#L152',
			],
		},
		{
			id: 'worker-name-27',
			process: 'mw-zettarepl',
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/zettarepl.py#L152-L153',
			],
		},
	],
	fixtures: {
		match: [
			{ process: 'middlewared (ze' },
			{ process: 'mw-zettarepl' },
			{ process: 'middlewared (ze', cgroupPath: '/system.slice/middlewared.service' },
		],
		noMatch: [
			{ process: 'middlewared (wo', cgroupPath: '/system.slice/middlewared.service' },
			{ process: 'asyncio_loop', cgroupPath: '/system.slice/middlewared.service' },
			{ process: 'python3', commandLine: '/app/worker.py' },
			{ process: 'mw-zettarepl-other' },
		],
	},
};
