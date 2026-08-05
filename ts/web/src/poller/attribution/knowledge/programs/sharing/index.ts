// The share-serving daemons — what a remote client actually talks to.
//
// Kept separate from ./platform because the ../clients group is only ever
// observable *through* these processes: a macOS Spotlight scan or a Windows
// Search crawl arrives as activity under smbd, never as itself.
//
// Source of truth: github.com/truenas/samba, truenas/nfs-utils,
// truenas/nfs-ganesha, truenas/avahi, truenas/netatalk.

import type { Program } from '../../types';
import { smbd } from './smbd';

export const sharingPrograms: Program[] = [smbd];
