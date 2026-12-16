// truenas_s3 — 27's native S3 service. `s3d` and its one forked child both present as
// `s3d`; its io_uring workers share the thread group, so fanotify reports the s3d pid.
// Observed on 27.0.0-RC.1 and 27.0.0 by writing and reading an object; objects live in `<dataset>/s3data/`.

import type { Program } from '../../types';

export const s3: Program = {
	id: 'truenas-s3',
	label: 'TrueNAS S3 service (s3d)',
	displayName: 's3d',
	category: 'client',
	expected: true,
	advice:
		'An S3 client is reading or writing a bucket served by TrueNAS’ S3 service. This is ' +
		'ordinary serving: something asked for data, so the drives behind the bucket’s dataset had ' +
		'to spin up. If the wakes look unattended, look at the client: a backup tool or sync ' +
		'agent that lists the bucket on a timer, or a lifecycle or replication job on the far ' +
		'side, wakes the pool just as an upload does.',
	sources: [
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/s3.py#L10',
	],
	signatures: [
		{
			id: 'cgroup-anchor',
			cgroupPath: '/system.slice/truenas_s3.service',
			process: 's3d',
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/service_/services/s3.py#L10',
			],
		},
		{
			id: 'binary-argv',
			process: 's3d',
			commandLine: /^\/usr\/bin\/s3d\b/,
			verifiedIn: ['TS-27.0.0-RC.1', 'TS-27.0.0'],
		},
	],
	fixtures: {
		match: [
			{ process: 's3d', commandLine: '/usr/bin/s3d', cgroupPath: '/system.slice/truenas_s3.service' },
			{ process: 's3d', commandLine: '/usr/bin/s3d' },
			{ process: 's3d', commandLine: '', cgroupPath: '/system.slice/truenas_s3.service' },
		],
		noMatch: [
			{ process: 's3d' },
			{ process: 'minio', commandLine: 'minio server /data', containerName: 'minio' },
			{ process: 's3d', commandLine: '/opt/s3d/bin/s3d --port 9000', containerName: 's3proxy' },
			{ process: 'rclone', cgroupPath: '/system.slice/truenas_s3.service' },
		],
	},
};
