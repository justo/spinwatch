// The share-serving daemons — what a remote client actually talks to.
//
// Kept separate from ./platform because the ../clients group is only ever
// observable *through* these processes: a macOS Spotlight scan or a Windows
// Search crawl arrives as activity under smbd, never as itself.
//
// Source of truth: github.com/truenas/samba, truenas/nfs-utils,
// truenas/nfs-ganesha, truenas/avahi, truenas/netatalk — plus truenas/linux
// for nfsd, whose worker threads live in the kernel rather than in nfs-utils.
//
// Note both members present under a name the software rewrites at runtime:
// Samba via process_set_title, nfsd via the sunrpc service name. Neither comm
// is guessable from documentation, which is what makes this group worth reading
// source for rather than inferring.

import type { Program } from '../../types';
import { nfsd } from './nfsd';
import { smbd } from './smbd';

export const sharingPrograms: Program[] = [smbd, nfsd];
