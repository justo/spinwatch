// Software TrueNAS ships that is not iX's own code. The line against ../truenas
// is authorship: middlewared and zettarepl are iX code; rclone, restic and rsync
// are upstream tools middlewared merely invokes. Cite the fork, not upstream —
// github.com/truenas/rclone and friends carry the same `TS-<release>` tags — but
// what middlewared *does* with them lives in truenas/middleware.

import type { Program } from '../../types';
import { chronyd } from './chronyd';
import { containerd } from './containerd';
import { containerdShim } from './containerd-shim';
import { cron } from './cron';
import { dockerd } from './dockerd';
import { netdata } from './netdata';
import { nginx } from './nginx';
import { qemu } from './qemu-system';
import { rclone } from './rclone';
import { restic } from './restic';
import { rsync } from './rsync';
import { smartctl } from './smartctl';
import { smartd } from './smartd';
import { snmpd } from './snmpd';
import { sssd } from './sssd';
import { syslogNg } from './syslog-ng';
import { journald } from './systemd-journald';
import { upsd } from './upsd';
import { upsmon } from './upsmon';
import { zed } from './zed';
import { zfs } from './zfs';
import { zpool } from './zpool';

export const platformPrograms: Program[] = [
	rclone,
	restic,
	rsync,
	containerd,
	containerdShim,
	chronyd,
	cron,
	dockerd,
	netdata,
	nginx,
	qemu,
	smartctl,
	smartd,
	snmpd,
	sssd,
	journald,
	syslogNg,
	upsd,
	upsmon,
	zed,
	zfs,
	zpool,
];
