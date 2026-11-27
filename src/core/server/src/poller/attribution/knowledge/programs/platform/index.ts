// Software TrueNAS ships that is not iX's own code. The line against ../truenas
// is authorship: middlewared and zettarepl are iX code; rclone, restic and rsync
// are upstream tools middlewared merely invokes. Cite the fork, not upstream —
// github.com/truenas/rclone and friends carry the same `TS-<release>` tags — but
// what middlewared *does* with them lives in truenas/middleware.

// No entry for host daemons that reach neither a watched pool nor daemonRe, checked
// on the 25.10.7 and 27.0.0-RC.1 rigs: chronyd, netdata, nginx, NUT, SNMP, SSSD, docker.

import type { Program } from '../../types';
import { cron } from './cron';
import { qemu } from './qemu-system';
import { rclone } from './rclone';
import { restic } from './restic';
import { rsync } from './rsync';
import { zed } from './zed';
import { zfs } from './zfs';
import { zpool } from './zpool';

export const platformPrograms: Program[] = [rclone, restic, rsync, cron, qemu, zed, zfs, zpool];
