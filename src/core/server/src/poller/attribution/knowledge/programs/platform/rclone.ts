// rclone — the engine behind TrueNAS Cloud Sync Tasks.
//
// middlewared builds the argv itself, always leading with `--config <path> -v
// --stats 1s` before any task-specific flags, so the `--stats 1s` pair is a
// reliable marker of a TrueNAS-driven run as opposed to someone running rclone
// by hand. Both are recognised; the TrueNAS shape is anchored more tightly so
// it wins on specificity and the audit trail records which one was seen.
//
// A Cloud Sync reads every file it is asked to consider, so it wakes every
// drive backing the source dataset — and it is scheduled, which is why it shows
// up as an unexplained 03:00 spin-up.

import type { Program } from '../../types';

export const rclone: Program = {
	id: 'rclone',
	label: 'rclone (Cloud Sync)',
	category: 'backup',
	expected: true,
	advice:
		'A cloud sync is reading files from the pool to upload them. On TrueNAS this is ' +
		'almost always a Cloud Sync Task; Data Protection → Cloud Sync Tasks holds its ' +
		'schedule. Drives have to spin up for it, so the useful question is whether the ' +
		'task needs to run as often as it does, not whether rclone is misbehaving. A task ' +
		'that scans a large dataset to discover a handful of changes will wake every drive ' +
		'backing it on every run.',
	sources: ['https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/cloud_sync.py'],
	signatures: [
		// The TrueNAS-built invocation. `--stats 1s` is middlewared's, not a
		// default, so it distinguishes a task run from a manual one.
		{
			id: 'task-run',
			process: 'rclone',
			commandLine: /--stats\s+1s/,
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/cloud_sync.py#L162-L165',
				'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/cloud_sync.py#L174',
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/cloud_sync.py#L207',
			],
		},
		// Any other rclone touching the pool — a manual run, a script, a cron
		// job. Same story for the user, so it earns the same label.
		{ id: 'any', process: 'rclone' },
	],
	fixtures: {
		match: [
			{
				process: 'rclone',
				commandLine: 'rclone --config /tmp/rclone.conf -v --stats 1s sync /mnt/pool2/shared remote:backup',
			},
			{
				process: 'rclone',
				commandLine: 'rclone --config /tmp/x.conf -v --stats 1s --fast-list --transfers 4 copy /mnt/tank remote:',
			},
			{ process: 'rclone', commandLine: 'rclone lsjson remote:' },
			{ process: 'rclone' },
		],
		noMatch: [
			{ process: 'restic', commandLine: 'restic --json -r b2:bucket/path backup /mnt/pool2' },
			{ process: 'rsync', commandLine: 'rsync -a /mnt/pool2/ /mnt/backup/' },
			// A word-boundary guard: a wrapper script is not rclone itself.
			{ process: 'rclone-wrapper' },
		],
	},
};
