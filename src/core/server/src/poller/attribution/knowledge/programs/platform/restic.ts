// restic — the engine behind TrueNAS Cloud Backup Tasks.
//
// Distinct from Cloud Sync (rclone) despite both shipping under "cloud":
// Cloud Sync mirrors files, Cloud Backup takes deduplicated snapshots into a
// restic repository. middlewared always passes `--json` and `-r <repo>`, and
// prefixes `--cache-dir` when a cache path is configured.
//
// Backup reads are the whole job, so a run wakes every drive backing the
// source dataset. Restic also periodically prunes and checks its repository,
// which is IO against the repo rather than the source — worth knowing when the
// wake does not line up with the backup schedule.

import type { Program } from '../../types';

export const restic: Program = {
	id: 'restic',
	label: 'restic (Cloud Backup)',
	category: 'backup',
	expected: true,
	advice:
		'A cloud backup is reading files from the pool. On TrueNAS this is a Cloud Backup ' +
		'Task — Data Protection → Cloud Backup Tasks holds its schedule. Unlike a Cloud ' +
		'Sync, restic also runs cache and repository maintenance, so a wake that does not ' +
		'match the backup schedule may be a prune or check rather than a backup. Drives ' +
		'must spin up either way; the schedule is the lever, not restic itself.',
	sources: [
		'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/cloud_backup/sync.py',
	],
	signatures: [
		// middlewared's invocation: `--json -r <type>:<url>/<path>`, optionally
		// preceded by `--cache-dir`.
		// UNVALIDATED(#545): read from source, argv never captured; if wrong, runs fall to `any` silently.
		{
			id: 'task-run',
			process: 'restic',
			commandLine: /--json\s+-r\s/,
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/cloud_backup/restic.py#L27',
				'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/cloud_backup/restic.py#L32',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/cloud_backup/restic.py#L31',
			],
		},
		// Repository cache maintenance — same program, not a backup run.
		{
			id: 'cache-cleanup',
			process: 'restic',
			commandLine: /\bcache\b.*--cleanup/,
			verifiedIn: ['TS-25.10.5', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/cloud_backup/sync.py#L100',
				'https://github.com/truenas/middleware/blob/TS-27.0.0-RC.1/src/middlewared/middlewared/plugins/cloud_backup/sync.py#L101',
			],
		},
		{ id: 'any', process: 'restic' },
	],
	fixtures: {
		match: [
			{
				process: 'restic',
				commandLine: 'restic --cache-dir /var/cache/restic --json -r b2:mybucket/backups backup .',
			},
			{ process: 'restic', commandLine: 'restic --json -r s3:example/repo snapshots' },
			{ process: 'restic', commandLine: 'restic --cache-dir /var/cache/restic cache --cleanup' },
			{ process: 'restic' },
		],
		noMatch: [
			{ process: 'rclone', commandLine: 'rclone --config /tmp/rclone.conf -v --stats 1s sync /mnt/pool2 remote:' },
			{ process: 'rsync', commandLine: 'rsync -a /mnt/pool2/ /mnt/backup/' },
			{ process: 'resticprofile' },
		],
	},
};
