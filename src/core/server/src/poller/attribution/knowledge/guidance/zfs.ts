// One entry per maintenance kind the probe reports; `causes/zfs.ts` maps a kind
// to its id.

import type { Guidance } from '../types';

const MW = 'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared/plugins/pool_';
const ZFS = 'https://github.com/truenas/zfs/blob/TS-25.10.7';
const WEBUI_HEALTH_CARD =
	'https://github.com/truenas/webui/blob/TS-25.10.7/src/app/pages/storage/components/dashboard-pool/storage-health-card/storage-health-card.component.html';

export const zfsScrub: Guidance = {
	id: 'zfs-scrub',
	label: 'ZFS scrub',
	category: 'system',
	expected: true,
	advice:
		'A scrub reads every allocated block in the pool to verify its checksum and repair what it can, so every ' +
		'member drive stays spun up for its whole run, which takes hours on a large pool. TrueNAS creates a scrub task with ' +
		'each pool: it fires Sundays at 00:00 by default, but only starts a scrub once the last one is about 35 days ' +
		'old (the threshold). On 25.10 the schedule is under Scheduled Scrub on the pool’s Storage Health card. ' +
		'Moving it to a time the drives are already awake costs nothing; scrubbing less often trades sleep for ' +
		'finding silent corruption later. A RAIDZ expansion also ends with a scrub.',
	sources: [
		`${MW}/scrub.py#L30-L36`,
		`${MW}/scrub.py#L268`,
		`${MW}/pool.py#L478`,
		`${ZFS}/man/man8/zpool-scrub.8#L44`,
		`${WEBUI_HEALTH_CARD}#L38`,
	],
};

export const zfsResilver: Guidance = {
	id: 'zfs-resilver',
	label: 'ZFS resilver',
	category: 'system',
	expected: false,
	advice:
		'A resilver rebuilds data a device is missing after a disk is replaced or attached, or comes back after ' +
		'being offline, so the pool’s drives stay busy until it finishes. Let it run: the pool is not fully ' +
		'redundant until it does. It is not routine, so check the pool’s status for the device behind it. TrueNAS ' +
		'raises resilver priority during a configurable window (18:00–09:00 every day by default), which finishes ' +
		'it sooner at the expense of other I/O.',
	sources: [`${MW}/resilver.py#L13-L16`, `${MW}/pool_operations.py#L28-L52`, `${ZFS}/man/man8/zpool-scrub.8#L44`],
};

export const zfsRebuild: Guidance = {
	id: 'zfs-rebuild',
	label: 'ZFS sequential rebuild',
	category: 'system',
	expected: false,
	advice:
		'A sequential rebuild restores redundancy after a device is replaced or attached with `-s`: it copies ' +
		'allocated space in order, as fast as possible, without verifying checksums, so ZFS starts a scrub when ' +
		'it completes, and the drives stay busy through both. Like a resilver it is not routine; check the pool’s ' +
		'status for the device behind it.',
	sources: [`${ZFS}/man/man8/zpool-replace.8#L85-L91`],
};

export const zfsTrim: Guidance = {
	id: 'zfs-trim',
	label: 'ZFS TRIM',
	category: 'system',
	expected: true,
	advice:
		'TRIM tells devices which blocks the pool no longer uses. ZFS only issues it to devices that accept ' +
		'discards (mostly SSDs), either continuously while the pool’s autotrim property is on, or all at once ' +
		'when someone runs `zpool trim`. TrueNAS exposes only the autotrim setting (Auto TRIM on the pool’s ' +
		'Storage Health card on 25.10). A trim that wakes spinning drives means the pool holds a device that ' +
		'accepts discards, or an on-demand trim was started by hand.',
	sources: [`${ZFS}/man/man7/zpoolprops.7#L289-L298`, `${ZFS}/man/man8/zpool-trim.8#L46`, `${WEBUI_HEALTH_CARD}#L64`],
};

export const zfsInitialize: Guidance = {
	id: 'zfs-initialize',
	label: 'ZFS initialize',
	category: 'system',
	expected: false,
	advice:
		'Initializing writes to every unallocated region of a device, usually so thin-provisioned or virtual ' +
		'storage allocates its backing space up front. TrueNAS’s middleware never starts one, so this is a ' +
		'`zpool initialize` someone ran. It keeps the drives busy until every free region is written; ' +
		'`zpool initialize -s` suspends it and `-c` cancels it.',
	sources: [`${ZFS}/man/man8/zpool-initialize.8#L45`],
};

export const zfsExpand: Guidance = {
	id: 'zfs-expand',
	label: 'ZFS RAIDZ expansion',
	category: 'system',
	expected: true,
	advice:
		'A disk was added to an existing RAIDZ vdev. Expansion reads all allocated space from the vdev’s disks ' +
		'and rewrites it across the wider vdev, then runs a pool-wide scrub to verify what it copied, so expect ' +
		'the pool’s drives to stay busy for hours or days. It is a one-off: let it finish.',
	sources: [`${ZFS}/man/man8/zpool-attach.8#L76-L109`, `${MW}/attach_disk.py#L21`],
};
