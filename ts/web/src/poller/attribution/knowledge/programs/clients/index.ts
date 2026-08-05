// Client-side software running on someone else's machine, seen only through a
// sharing daemon: macOS Spotlight indexing a share, Windows Search, desktop
// thumbnailers.
//
// No TrueNAS repo covers these — they are the one group where a live process
// snapshot and observed path patterns are the primary evidence rather than
// source. Expect signatures leaning on `path` and on smbd lineage.

import type { Program } from '../../types';

export const clientsPrograms: Program[] = [];
