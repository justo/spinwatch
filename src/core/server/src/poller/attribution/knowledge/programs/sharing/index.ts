// Share servers: a remote client's file activity appears under one of these, such as
// a Spotlight scan arriving as SMB activity under smbd.

// No entry for discovery (avahi, nmbd, 27's truenas-discoveryd), winbindd, the NFS RPC
// helpers or SCST's iSCSI threads: none touches a watched pool, checked on 25.10.7 and 27.

import type { Program } from '../../types';
import { nfsd } from './nfsd';
import { proftpd } from './proftpd';
import { smbd } from './smbd';
import { sshd } from './sshd';

export const sharingPrograms: Program[] = [smbd, nfsd, proftpd, sshd];
