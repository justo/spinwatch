// TrueNAS middlewared — the platform's management/API daemon.
//
// How it presents changed between release trains, and the knowledge base has to
// recognise both because users sit on both:
//
//   25.x  main.py calls set_thread_name('asyncio_loop') on the event-loop
//         thread. That thread is the main thread, and the main thread's comm is
//         the process comm, so /proc/<pid>/comm reads `asyncio_loop` while argv
//         still names middlewared. fanotify reports the thread-group id, which
//         is why we see the main thread and not one of the workers.
//
//   27    the rename moved to set_name('middlewared') plus
//         set_cmdline('middlewared'). comm becomes `middlewared`, and argv is
//         *overwritten in place* — set_cmdline memmoves the new string over the
//         original buffer and zero-fills the remainder, so
//         /proc/<pid>/cmdline reads exactly `middlewared` and the original
//         `/usr/bin/python3 /usr/local/bin/middlewared` is gone. First read at
//         TS-26.0.0-BETA.2, before the release was renumbered 27.
//
// Both trains also run a `loop_monitor` thread. It is deliberately not a
// signature: it is not the main thread, so its comm lives at
// /proc/<pid>/task/<tid>/comm and never surfaces as the process comm that
// fanotify attribution reads.
//
// The bare `asyncio_loop` comm is never enough on its own — any Python asyncio
// service can present the same thread name — so every 25.x signature requires
// corroboration from the command line or the parent process.

import type { Program } from '../../types';

export const middlewared: Program = {
	id: 'truenas-middlewared',
	label: 'TrueNAS middlewared',
	displayName: 'middlewared',
	category: 'system',
	expected: true,
	advice:
		'TrueNAS’ management daemon. It periodically queries datasets and pools for ' +
		'space, quota and snapshot information, and for the alert and reporting subsystems. These are ' +
		'almost always reads, never writes. This is normal on any TrueNAS system and is not a ' +
		'misbehaving application. If it is keeping drives awake, the reporting and alert ' +
		'intervals are the settings worth looking at.',
	sources: [
		// set_name / set_cmdline — how the rename and the argv rewrite work.
		'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/utils/prctl.py',
		// The shipped systemd unit — the cgroup anchor used below.
		'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/debian/middlewared.service',
	],
	signatures: [
		// 25.x ZFS/datastore workers set this title via setproctitle; Linux
		// truncates comm to 15 bytes. Keep the service guard so an unrelated
		// process with the same short name is not claimed.
		{
			id: 'worker-title',
			process: 'middlewared (wo',
			cgroupPath: '/system.slice/middlewared.service',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.7'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/worker.py#L143',
				'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/worker.py#L142',
			],
		},
		// 25.x — the renamed asyncio thread, confirmed by the command line.
		{
			id: 'asyncio-loop-argv',
			process: 'asyncio_loop',
			commandLine: /middlewared/,
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/middlewared/main.py#L1340',
				'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/main.py#L1381',
			],
		},
		// 25.x — same, confirmed by lineage instead: middlewared forks worker
		// processes that inherit the thread name without always carrying a
		// useful argv.
		{
			id: 'asyncio-loop-lineage',
			process: 'asyncio_loop',
			parentProcess: 'middlewared',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5'],
		},
		// 27 — renamed *and* argv overwritten, so the command line is the bare
		// word. Ties `cgroup-anchor` inside the unit; the id tie-break records that.
		{
			id: 'renamed-bare-argv',
			process: 'middlewared',
			commandLine: /^middlewared$/,
			verifiedIn: ['TS-26.0.0-BETA.2', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: ['https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/middlewared/main.py#L2003-L2004'],
		},
		// 25.x only: without the rename the comm is just the interpreter, which
		// the generic-name enricher would turn into "middlewared" by guesswork.
		// Recognising it here yields a program id instead of a lucky basename.
		// Cannot fire on 27, where argv no longer contains a path.
		{
			id: 'interpreter-argv',
			process: ['python', 'python3'],
			commandLine: /\bmiddlewared\b/,
			verifiedIn: ['TS-25.10.5'],
		},
		// Catches the forked workers, which carry neither a useful comm nor argv.
		// The comm list is load-bearing: a cgroup identifies a process *tree*, and
		// middlewared spawns rsync, cloud-sync and zettarepl into its own — a bare
		// { cgroupPath } would claim all of them.
		{
			id: 'cgroup-anchor',
			cgroupPath: '/system.slice/middlewared.service',
			process: ['asyncio_loop', 'middlewared', 'python', 'python3'],
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5', 'TS-26.0.0-BETA.2', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/middleware/blob/TS-25.04.2.6/src/middlewared/debian/middlewared.service',
				'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/debian/middlewared.service',
				'https://github.com/truenas/middleware/blob/TS-27.0.0/src/middlewared/debian/middlewared.service',
			],
		},
	],
	fixtures: {
		match: [
			{ process: 'middlewared (wo', cgroupPath: '/system.slice/middlewared.service' },
			// 25.x shapes.
			{ process: 'asyncio_loop', commandLine: '/usr/bin/python3 /usr/local/bin/middlewared' },
			{ process: 'asyncio_loop', commandLine: 'middlewared' },
			{ process: 'asyncio_loop', parentProcess: 'middlewared' },
			{ process: 'python3', commandLine: '/usr/bin/python3 /usr/local/bin/middlewared' },
			// 27 shape — comm and argv both the bare word after set_cmdline,
			// as observed live on 27.0.0-RC.1 and 27.0.0.
			{ process: 'middlewared', commandLine: 'middlewared' },
			{ process: 'middlewared', rawProcess: 'middlewared', commandLine: 'middlewared' },
			// Unit-anchored (#176). The first is the worker shape that neither
			// 25.x signature can reach: a bare thread name, no argv, no lineage.
			{ process: 'asyncio_loop', cgroupPath: '/system.slice/middlewared.service' },
			{ process: 'python3', commandLine: '', cgroupPath: '/system.slice/middlewared.service' },
		],
		noMatch: [
			{ process: 'middlewared (wo' },
			{ process: 'middlewared (wo', cgroupPath: '/system.slice/other.service' },
			{ process: 'middlewared (ze', cgroupPath: '/system.slice/middlewared.service' },
			// Some other asyncio service — the whole reason a bare comm match is unsafe.
			{ process: 'asyncio_loop', commandLine: '/usr/bin/python3 /app/myapp.py' },
			{ process: 'asyncio_loop', commandLine: '', parentProcess: 'supervisord' },
			// Bare thread name with nothing corroborating it.
			{ process: 'asyncio_loop' },
			{ process: 'python3', commandLine: '/usr/bin/python3 /app/worker.py' },
			// A word-boundary guard: a path that merely contains the name as a
			// substring is not middlewared.
			{ process: 'python3', commandLine: '/usr/bin/python3 /app/middlewaredump.py' },
			// Another unit entirely — the cgroup anchor must be exact, not a
			// prefix or substring test.
			{ process: 'asyncio_loop', cgroupPath: '/system.slice/some-other.service' },
			{ process: 'asyncio_loop', cgroupPath: '/system.slice/middlewared.service.d' },
			// Software middlewared *spawns* into its own cgroup. These are real
			// other programs, and claiming them would mislabel history — the whole
			// reason the signature above names the comms it accepts. zettarepl is
			// the pointed case: with a bare cgroup anchor it lost to middlewared
			// purely because "truenas-middlewared" sorts before "zettarepl".
			{ process: 'zettarepl', cgroupPath: '/system.slice/middlewared.service' },
			{ process: 'rsync', cgroupPath: '/system.slice/middlewared.service' },
			{ process: 'rclone', cgroupPath: '/system.slice/middlewared.service' },
			{ process: 'ffmpeg', cgroupPath: '/system.slice/middlewared.service' },
		],
	},
};
