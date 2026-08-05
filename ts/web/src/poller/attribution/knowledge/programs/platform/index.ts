// Software TrueNAS ships that is not iX's own code — general-purpose tools and
// base-OS daemons, packaged and often forked, but not written here. The line
// against ../truenas is authorship: middlewared and zettarepl are iX code;
// rclone, restic and rsync are upstream tools middlewared merely invokes.
//
// Source of truth is the fork rather than upstream, because the fork is what
// runs: github.com/truenas/rclone, truenas/restic, truenas/smartmontools,
// truenas/zfs, all carrying the same `TS-<release>` tags as middleware. What
// middlewared *does* with them — the argv it builds, the schedule it runs them
// on — lives in truenas/middleware, and that is usually the more useful read.
//
// A caveat that decides what belongs here at all: the knowledge base only sees
// processes that reach `stages/enrich.ts`, i.e. those doing file operations on
// a watched mountpoint. Daemons that wake drives *below* the filesystem —
// smartd polling SMART over ioctl, zed reacting to pool events — never produce
// an attribution to match, so an entry for one would be a signature that can
// never fire. Those arrive through `causes/journal.ts`, which does not consult
// the knowledge base at all. See #180.

import type { Program } from '../../types';
import { rclone } from './rclone';
import { restic } from './restic';
import { rsync } from './rsync';

export const platformPrograms: Program[] = [rclone, restic, rsync];
