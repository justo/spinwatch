// Software TrueNAS ships that is not iX's own code. The line against ../truenas
// is authorship: middlewared and zettarepl are iX code; rclone, restic and rsync
// are upstream tools middlewared merely invokes. Cite the fork, not upstream —
// github.com/truenas/rclone and friends carry the same `TS-<release>` tags — but
// what middlewared *does* with them lives in truenas/middleware.
//
// What belongs here at all is decided by a caveat: the KB only sees processes
// reaching `stages/enrich.ts`, i.e. doing file operations on a watched
// mountpoint. Daemons that wake drives *below* the filesystem — smartd polling
// over ioctl, zed reacting to pool events — never produce an attribution to
// match, so an entry would be a signature that can never fire. Those arrive via
// `causes/journal.ts`, which does not consult the KB (#180).

// netdata, libvirtd and systemd-machined touch no pool mount on 27.0.0-RC.1; netdata
// writes only to the system dataset, which placement (#225) reports, not the KB.

import type { Program } from '../../types';
import { rclone } from './rclone';
import { restic } from './restic';
import { rsync } from './rsync';

export const platformPrograms: Program[] = [rclone, restic, rsync];
