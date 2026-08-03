// TrueNAS middlewared — the platform's management/API daemon.
//
// It runs as a Python asyncio service and renames its main thread via
// prctl(PR_SET_NAME) to `asyncio_loop`. fanotify reports the thread-group id, and
// the main thread's comm *is* the process comm, so /proc/<pid>/comm reads
// `asyncio_loop` while the command line still names middlewared. Left alone it
// shows up in the UI as a mystery process doing constant low-rate reads.
//
// The bare comm is deliberately never enough on its own: any Python asyncio
// service can present the same thread name, so every signature requires
// corroboration from the command line or the parent process.

import type { Program } from '../types';

export const middlewared: Program = {
	id: 'truenas-middlewared',
	label: 'TrueNAS middlewared',
	displayName: 'middlewared',
	category: 'system',
	expected: true,
	advice:
		'TrueNAS’ management daemon. It periodically queries datasets and pools for ' +
		'space, quota and snapshot information, and for the alert and reporting subsystems — ' +
		'almost always reads, never writes. This is normal on any TrueNAS system and is not a ' +
		'misbehaving application. If it is keeping drives awake, the reporting and alert ' +
		'intervals are the settings worth looking at.',
	signatures: [
		// The renamed asyncio thread, confirmed by the command line.
		{ process: 'asyncio_loop', commandLine: /middlewared/ },
		// Same, confirmed by lineage instead — middlewared forks worker processes
		// that inherit the thread name without always carrying a useful argv.
		{ process: 'asyncio_loop', parentProcess: 'middlewared' },
		// Presenting under its own name (no prctl rename, or an already-enriched row).
		{ process: 'middlewared' },
		// The rename is not guaranteed — without it the comm is just the
		// interpreter, which the generic-name enricher would turn into
		// "middlewared" by guesswork. Recognising it here yields a program id
		// instead of a lucky basename.
		{ process: ['python', 'python3'], commandLine: /\bmiddlewared\b/ },
	],
	fixtures: {
		match: [
			{ process: 'asyncio_loop', commandLine: '/usr/bin/python3 /usr/local/bin/middlewared' },
			{ process: 'asyncio_loop', commandLine: 'middlewared' },
			{ process: 'asyncio_loop', parentProcess: 'middlewared' },
			{ process: 'middlewared', commandLine: '/usr/bin/python3 /usr/local/bin/middlewared' },
			// A backfilled row whose process_name was already rewritten by an enricher.
			{ process: 'middlewared', rawProcess: 'asyncio_loop', commandLine: '' },
			{ process: 'python3', commandLine: '/usr/bin/python3 /usr/local/bin/middlewared' },
		],
		noMatch: [
			// Some other asyncio service — the whole reason a bare comm match is unsafe.
			{ process: 'asyncio_loop', commandLine: '/usr/bin/python3 /app/myapp.py' },
			{ process: 'asyncio_loop', commandLine: '', parentProcess: 'supervisord' },
			// Bare thread name with nothing corroborating it.
			{ process: 'asyncio_loop' },
			{ process: 'python3', commandLine: '/usr/bin/python3 /app/worker.py' },
			// A word-boundary guard: a path that merely contains the name as a
			// substring is not middlewared.
			{ process: 'python3', commandLine: '/usr/bin/python3 /app/middlewaredump.py' },
		],
	},
};
