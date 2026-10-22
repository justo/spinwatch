// The share-serving daemons — what a remote client actually talks to. Kept
// apart from ./platform because ../clients is only ever observable *through*
// these: a Spotlight scan arrives as activity under smbd, never as itself.
//
// Source: github.com/truenas/samba, truenas/nfs-utils, truenas/nfs-ganesha,
// truenas/avahi, truenas/netatalk, plus truenas/linux for nfsd, whose worker
// threads live in the kernel. Both members present under a name the software
// rewrites at runtime — Samba via process_set_title, nfsd via the sunrpc
// service name — and neither comm is guessable from documentation, which is
// what makes this group worth reading source for.

// Not a wake source: 27's `truenas-discoveryd` (replacing avahi, nmbd and wsdd) holds
// only sockets, checked on 27.0.0-RC.1, so it gets no entry.

import type { Program } from '../../types';
import { nfsd } from './nfsd';
import { smbd } from './smbd';

export const sharingPrograms: Program[] = [smbd, nfsd];
