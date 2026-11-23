// NFS server — the kernel threads that serve NFS clients.
//
// Unlike smbd, nfsd is not a userspace daemon. `rpc.nfsd` only asks the kernel
// to spin up server threads and exits; the threads that actually do the reads
// and writes live in the kernel and carry an empty cmdline, so comm is the only
// signal available.
//
// That comm is `nfsd`, and the chain is worth recording because it is three
// hops from anything named in NFS documentation:
//
//   fs/nfsd/nfssvc.c   nfsd_programs[].pg_name = "nfsd"
//   net/sunrpc/svc.c   serv->sv_name = prog->pg_name
//   net/sunrpc/svc.c   kthread_create_on_node(..., "%s", serv->sv_name)
//
// A wake attributed to nfsd means a remote client asked for data. There is no
// schedule to tune and no misbehaviour to correct — the drives are awake
// because the NAS is doing its job — so the advice points at the client.

import type { Program } from '../../types';

export const nfsd: Program = {
	id: 'nfsd',
	label: 'NFS server (nfsd)',
	category: 'client',
	expected: true,
	advice:
		'An NFS client is reading or writing an export. Like SMB, this is ordinary file ' +
		'serving — a remote machine asked for data and the drives had to spin up. Because ' +
		'nfsd runs in the kernel, SpinWatch cannot see which client is responsible from the ' +
		'process alone; the exported path in the event detail is the better clue. If the ' +
		'wakes look unattended, suspect an automount that re-scans on a timer, a backup ' +
		'client walking the export, or a desktop file manager generating previews rather ' +
		'than a person using it.',
	sources: [
		// TrueNAS runs the NFS server under the nfs-server systemd unit.
		'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/service_/services/nfs.py#L14',
	],
	signatures: [
		{
			id: 'kernel-thread',
			process: 'nfsd',
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5', 'TS-27.0.0-RC.1'],
			source: [
				'https://github.com/truenas/linux/blob/TS-25.04.2.6/fs/nfsd/nfssvc.c#L122',
				'https://github.com/truenas/linux/blob/TS-25.04.2.6/net/sunrpc/svc.c#L494',
				'https://github.com/truenas/linux/blob/TS-25.04.2.6/net/sunrpc/svc.c#L813',
				'https://github.com/truenas/linux/blob/TS-25.10.5/fs/nfsd/nfssvc.c#L122',
				'https://github.com/truenas/linux/blob/TS-25.10.5/net/sunrpc/svc.c#L494',
				'https://github.com/truenas/linux/blob/TS-25.10.5/net/sunrpc/svc.c#L813',
				'https://github.com/truenas/linux/blob/TS-27.0.0-RC.1/fs/nfsd/nfssvc.c#L112',
				'https://github.com/truenas/linux/blob/TS-27.0.0-RC.1/net/sunrpc/svc.c#L549',
				'https://github.com/truenas/linux/blob/TS-27.0.0-RC.1/net/sunrpc/svc.c#L885',
			],
		},
	],
	fixtures: {
		match: [
			// Kernel thread: comm only, no cmdline.
			{ process: 'nfsd', commandLine: '' },
			{ process: 'nfsd' },
		],
		noMatch: [
			// The userspace starter is a different process and does no file IO.
			{ process: 'rpc.nfsd', commandLine: '/usr/sbin/rpc.nfsd 8' },
			{ process: 'rpc.mountd' },
			{ process: 'smbd' },
			// A word-boundary guard against a lookalike.
			{ process: 'nfsdcld' },
		],
	},
};
