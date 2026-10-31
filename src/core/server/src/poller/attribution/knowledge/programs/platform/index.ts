// Software TrueNAS ships that is not iX's own code. The line against ../truenas
// is authorship: middlewared and zettarepl are iX code; rclone, restic and rsync
// are upstream tools middlewared merely invokes. Cite the fork, not upstream —
// github.com/truenas/rclone and friends carry the same `TS-<release>` tags — but
// what middlewared *does* with them lives in truenas/middleware.
//
// A daemon that only wakes drives below the filesystem reaches the KB through the
// journal (#180); it gets an entry once a capture spanning a real wake shows it (#278).

// netdata, libvirtd and systemd-machined touch no pool mount on 27.0.0-RC.1; netdata
// writes only to the system dataset, which placement (#225) reports, not the KB.

import type { Program } from '../../types';
import { rclone } from './rclone';
import { restic } from './restic';
import { rsync } from './rsync';

export const platformPrograms: Program[] = [rclone, restic, rsync];
