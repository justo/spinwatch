// Share servers and their discovery, authentication and protocol helpers.
// A remote client's file activity can appear under one of these processes,
// such as a Spotlight scan arriving as SMB activity under smbd.

// Not a wake source: 27's `truenas-discoveryd` (replacing avahi, nmbd and wsdd) holds
// only sockets, checked on 27.0.0-RC.1, so it gets no entry.

import type { Program } from '../../types';
import { avahi } from './avahi-daemon';
import { iscsi } from './iscsi-target';
import { nfsd } from './nfsd';
import { nmbd } from './nmbd';
import { proftpd } from './proftpd';
import { gssd } from './rpc-gssd';
import { nfsIdmapd } from './rpc-idmapd';
import { mountd } from './rpc-mountd';
import { statd } from './rpc-statd';
import { rpcbind } from './rpcbind';
import { smbd } from './smbd';
import { sshd } from './sshd';
import { winbindd } from './winbindd';

export const sharingPrograms: Program[] = [
	smbd,
	nfsd,
	avahi,
	gssd,
	iscsi,
	mountd,
	nfsIdmapd,
	nmbd,
	proftpd,
	rpcbind,
	sshd,
	statd,
	winbindd,
];
