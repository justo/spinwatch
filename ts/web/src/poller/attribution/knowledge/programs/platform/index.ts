// Base-OS daemons TrueNAS packages and ships: smartd, zed and the ZFS kernel
// threads, chrony, plocate, unattended-upgrades.
//
// TrueNAS forks these rather than taking the distro build, so the shipping
// source is github.com/truenas/smartmontools, truenas/zfs and friends — all
// carrying the same `TS-<release>` tags as middleware. Read the fork, not
// upstream: the fork is what runs.

import type { Program } from '../../types';

export const platformPrograms: Program[] = [];
