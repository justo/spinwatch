// Samba — SMB/CIFS file sharing.
//
// One smbd process is forked per connected client, so this is usually the most
// visible waker on a NAS: it is the actual file serving the pool exists to do.
// Deliberately broad and low-specificity, so that narrower programs (a macOS
// Spotlight indexer writing .DS_Store over the same share, say) win on
// specificity without either program referencing the other.
//
// No `source` or `verifiedIn` yet: this entry was written from inference, not
// from reading github.com/truenas/samba. That absence is the signal — it is
// what keeps this at the `documented`/`inferred` end of #175's confidence
// tiers until the sharing batch cites the shipping source.

import type { Program } from '../../types';

export const smbd: Program = {
	id: 'samba-smbd',
	label: 'Samba (SMB file sharing)',
	category: 'client',
	expected: true,
	advice:
		'A connected SMB client is reading or writing the share. This is ordinary file ' +
		'serving — the drives are awake because something asked for data. If the wakes look ' +
		'unattended, the usual causes are a client-side indexer, a thumbnail generator, or a ' +
		'backup tool walking the share rather than a person using it.',
	signatures: [{ process: ['smbd', 'smbd-notifyd'] }, { process: 'smbd', containerName: /samba/i }],
	fixtures: {
		match: [
			{ process: 'smbd', commandLine: '/usr/sbin/smbd --foreground --no-process-group' },
			{ process: 'smbd-notifyd' },
			{ process: 'smbd', containerName: 'samba-server' },
		],
		noMatch: [
			{ process: 'nfsd' },
			{ process: 'winbindd' },
			{ process: 'smbstatus' },
			{ process: 'asyncio_loop', commandLine: '/usr/bin/python3 /usr/local/bin/middlewared' },
		],
	},
};
