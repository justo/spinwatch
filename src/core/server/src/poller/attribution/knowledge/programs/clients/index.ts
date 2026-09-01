// Client-side software on someone else's machine, seen only through a sharing
// daemon: macOS Spotlight indexing a share, Windows Search, thumbnailers.
//
// No TrueNAS repo covers these — the one group where a live process snapshot
// and observed path patterns are the primary evidence rather than source, so
// expect signatures leaning on `path` and on smbd lineage.

import type { Program } from '../../types';

export const clientsPrograms: Program[] = [];
