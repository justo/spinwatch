// rsync — TrueNAS Rsync Tasks, and any other rsync walking the pool.
//
// middlewared assembles the argv from the task's checkboxes, so almost every
// flag is optional and there is no stable marker to anchor on: `-a`, `-zz`,
// `--delay-updates`, `--delete-delay`, `-X`, `-p`, `-r` and `-t` each appear
// only when their box is ticked. 27 always adds `--timeout=300`, but that is a
// common hand-typed flag too. That rules out a TrueNAS-specific signature of
// the kind rclone and restic get, so this entry is deliberately broad and
// low-specificity — like smbd, it should lose to any narrower program that also
// matches.
//
// rsync forks a sender and a receiver that both present as `rsync`, so a single
// transfer shows up as several processes; the parent-anchored signature keeps
// the children attributed rather than falling through to a bare comm match.
//
// Note TrueNAS also runs `rsync -az` internally to migrate the system dataset.
// That is genuinely rsync touching storage, so it is not excluded — the label
// is honest either way.

import type { Program } from '../../types';

export const rsync: Program = {
	id: 'rsync',
	label: 'rsync',
	category: 'backup',
	expected: true,
	advice:
		'An rsync transfer is walking the pool. On TrueNAS this is usually an Rsync Task ' +
		'(Data Protection → Rsync Tasks), but it can equally be a remote machine pulling ' +
		'from a share or a script run by hand. rsync compares metadata for every file in ' +
		'scope before transferring anything, so even a run that copies nothing still reads ' +
		'the directory tree and wakes the drives behind it. If the wakes are unwanted, the ' +
		'schedule or the breadth of the source path is what to change.',
	sources: ['https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/rsync.py'],
	signatures: [
		// Forked sender/receiver children of a transfer already under way.
		{ id: 'forked-child', process: 'rsync', parentProcess: 'rsync' },
		// Any rsync. No TrueNAS-specific flag survives the task's optional
		// flag assembly, so there is nothing tighter to anchor to.
		{
			id: 'any',
			process: 'rsync',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/plugins/rsync.py#L556',
				'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/rsync.py#L437',
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/plugins/rsync.py#L497-L501',
			],
		},
	],
	fixtures: {
		match: [
			{
				process: 'rsync',
				commandLine: 'rsync -a -zz --delete-delay /mnt/pool2/shared rsync://user@backup.example/shared',
			},
			{ process: 'rsync', commandLine: 'rsync -az /var/db/system/ /var/run/middleware/system.new' },
			{ process: 'rsync', parentProcess: 'rsync' },
			{ process: 'rsync' },
		],
		noMatch: [
			{ process: 'rclone', commandLine: 'rclone --config /tmp/rclone.conf -v --stats 1s sync /mnt/pool2 remote:' },
			{ process: 'restic', commandLine: 'restic --json -r b2:bucket/repo backup /mnt/pool2' },
			{ process: 'ssh', commandLine: 'ssh -l user backup.example rsync --server' },
			{ process: 'rsyncd' },
		],
	},
};
