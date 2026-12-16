// Samba — SMB/CIFS file sharing.
//
// smbd is a family of processes, not one, and the distinction matters because
// the member that actually reads the pool is the one that is hardest to
// recognise. Samba's `process_set_title(short, long, ...)` sets *both* halves
// of the identity: the short form goes through prctl(PR_SET_NAME) into comm,
// the long form through setproctitle() into argv.
//
//   parent          comm `smbd`             argv `/usr/sbin/smbd --foreground …`
//   notify helper   comm `smbd-notifyd`     argv `notifyd`
//   cleanup helper  comm `smbd-cleanupd`    argv `cleanupd`
//   per-client      comm `smbd[<addr>]`     argv `client [<addr>]`
//
// The per-client child is forked on every connection and is the process serving
// file data, so it is the one attributions overwhelmingly land on — and its
// comm is not the literal `smbd`. It also gets truncated: short_comment is
// char[16], so prctl receives at most 15 characters and a longer address is cut
// mid-way (`smbd[192.168.1`). Matching it therefore needs a prefix pattern,
// which costs one of the registry's unanchored slots — a fair price for the
// most common SMB shape there is.
//
// Deliberately broad and low-specificity overall, so that narrower programs (a
// macOS Spotlight indexer writing .DS_Store over the same share, say) win on
// specificity without either program referencing the other.

import type { Program } from '../../types';

export const smbd: Program = {
	id: 'samba-smbd',
	label: 'Samba (SMB file sharing)',
	// Collapses every per-client child onto one name. Without it the client
	// address leaks into the identity two different ways depending on how long
	// the address is: a short one passes through as `smbd[10.0.0.5]`, giving a
	// separate identity per client, while one that fills the 15-char comm is
	// treated as kernel-truncated by the generic-name enricher, which then
	// substitutes a token off the command line and yields `[192.168.1.50]`.
	// Since the KB settles identity before that chain runs, naming it here
	// fixes both. The address is not lost — it stays in the command line.
	displayName: 'smbd',
	category: 'client',
	expected: true,
	advice:
		'A connected SMB client is reading or writing the share. This is ordinary file ' +
		'serving: the drives are awake because something asked for data. If the wakes look ' +
		'unattended, the usual causes are a client-side indexer, a thumbnail generator, or a ' +
		'backup tool walking the share rather than a person using it. Samba forks one process ' +
		'per connection, so several at once is normal and means several clients, not a fault.',
	sources: [
		// TrueNAS runs Samba under the smbd systemd unit.
		'https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/service_/services/cifs.py#L11',
		// process_set_title — comm via prctl, argv via setproctitle.
		'https://github.com/truenas/samba/blob/TS-25.10.5/lib/util/util_process.c',
	],
	signatures: [
		// Per-client child — the one doing the file IO. Prefix-matched because
		// the address is baked into comm and truncated at 15 characters.
		{
			id: 'per-client-child',
			process: /^smbd\[/,
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/samba/blob/TS-25.04.2.6/source3/smbd/server.c#L1031',
				'https://github.com/truenas/samba/blob/TS-25.10.5/source3/smbd/server.c#L1037',
				'https://github.com/truenas/samba/blob/TS-27.0.0/source3/smbd/server.c#L1143',
			],
		},
		// Parent daemon and the two named helpers.
		{
			id: 'daemon',
			process: ['smbd', 'smbd-notifyd', 'smbd-cleanupd'],
			verifiedIn: ['TS-25.04.2.6', 'TS-25.10.5', 'TS-27.0.0-RC.1', 'TS-27.0.0'],
			source: [
				'https://github.com/truenas/samba/blob/TS-25.04.2.6/source3/smbd/server.c#L426',
				'https://github.com/truenas/samba/blob/TS-25.04.2.6/source3/smbd/server.c#L645',
				'https://github.com/truenas/samba/blob/TS-25.10.5/source3/smbd/server.c#L426',
				'https://github.com/truenas/samba/blob/TS-25.10.5/source3/smbd/server.c#L645',
				'https://github.com/truenas/samba/blob/TS-27.0.0/source3/smbd/server.c#L499',
				'https://github.com/truenas/samba/blob/TS-27.0.0/source3/smbd/server.c#L719',
			],
		},
		{ id: 'container', process: 'smbd', containerName: /samba/i },
	],
	fixtures: {
		match: [
			{ process: 'smbd', commandLine: '/usr/sbin/smbd --foreground --no-process-group' },
			// Helpers: argv is the bare short name after setproctitle.
			{ process: 'smbd-notifyd', commandLine: 'notifyd' },
			{ process: 'smbd-cleanupd', commandLine: 'cleanupd' },
			// Per-client children, including the truncated form.
			{ process: 'smbd[192.168.1.50]', commandLine: 'client [192.168.1.50]' },
			{ process: 'smbd[192.168.1', commandLine: 'client [192.168.1.200]' },
			{ process: 'smbd[fd00::1]', commandLine: 'client [fd00::1]' },
			{ process: 'smbd', containerName: 'samba-server' },
		],
		noMatch: [
			{ process: 'nfsd' },
			{ process: 'winbindd' },
			{ process: 'smbstatus' },
			{ process: 'asyncio_loop', commandLine: '/usr/bin/python3 /usr/local/bin/middlewared' },
			// A prefix guard: the pattern requires the bracket, so an unrelated
			// binary merely starting with "smbd" is not claimed by it.
			{ process: 'smbdiagnose' },
		],
	},
};
